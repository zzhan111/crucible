/**
 * P3.5 §2.2 — 持久化 repository 层。
 *
 * 4 个表的 typed insert/query。契约身份 = (family, version),version 为规范化 TEXT(见 migration 005)。复用 P3 的 scorerCacheKey 作为 artifact_hash
 * (cache 与 sink 用同一 hash 语义,key 一致便于对账)。
 *
 * 所有写入是 sink:调用方决定何时落库(不在热路径强制写)。读路径给历史查询用。
 *
 * spec ref: docs/superpowers/specs/crucible-p3.5-spec.md §2.2
 */
import { z } from 'zod';
import type { DB } from './db.js';
import { scorerCacheKey } from '../cache/scorer-cache.js';
import type { ScoreReport } from '../scorer/types.js';
import type { ABResult } from '../ab/comparison.js';
import type { ExpansionProposal } from '../agents/curator.js';

// ───────────────────── 契约版本 ─────────────────────

/**
 * 契约版本规范化 → TEXT 主键值。
 * 接受 number(YAML `version: 1.1` 解析成 1.1)或 string(`'1.1'` / `'v2'` / `'1.2.0-rc.1'`)。
 * 规则:去掉可选 `v` 前缀;必须是 1~3 段无前导零的数字,可带语义版本 prerelease/build 后缀;
 * 各段全为 0(`0` / `0.0`)视为非法。
 * 注意:YAML 把 `1.10` 解析成数字 1.1,需要区分时请在 YAML 里写成字符串 `'1.10'`。
 */
const VERSION_RE = /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,2}(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

export function normalizeContractVersion(raw: unknown): string {
  const text = typeof raw === 'number' && Number.isFinite(raw)
    ? String(raw)
    : typeof raw === 'string' ? raw.trim().replace(/^v/i, '') : '';
  const core = text.split(/[-+]/)[0];
  if (!VERSION_RE.test(text) || core.split('.').every(part => part === '0')) {
    throw new Error(`非法契约版本 ${JSON.stringify(raw)}(需如 1 / 1.1 / 1.2.0 的正版本号)`);
  }
  return text;
}

const VersionInput = z.union([z.number(), z.string()]).transform(normalizeContractVersion);

/** 契约身份:同一版本号在不同契约族下是不同契约。 */
export interface ContractRef {
  family: string;
  version: number | string;
}

function ref(r: ContractRef): { family: string; version: string } {
  return { family: r.family, version: normalizeContractVersion(r.version) };
}

// ───────────────────── 输入 zod schemas ─────────────────────

export const ContractRecordInput = z.object({
  version: VersionInput,
  family: z.string().min(1),
  yaml_text: z.string().min(1),
  parent_version: VersionInput.nullable().optional(), // 同族上一版本
  diff_summary: z.string().nullable().optional(),
  tenant_id: z.string().optional(), // P4.2: 轻量租户列,默认 'default'
});
export type ContractRecordIn = z.input<typeof ContractRecordInput>;
export interface ContractRecord {
  family: string;
  version: string;
  yaml_text: string;
  parent_version: string | null;
  diff_summary: string | null;
}

// ───────────────────── artifact hash ─────────────────────

/**
 * 计算 artifact 持久化 hash。复用 scorerCacheKey 的 hash(artifact JSON) 语义,
 * 但**不含 contract version** — 持久化层 (artifact_hash, contract) 是联合键,
 * artifact_hash 本身只标识工件。
 */
export function artifactHash(artifact: unknown): string {
  // scorerCacheKey 拼了 version;这里传固定占位再截取,保证纯 artifact hash 稳定。
  // 直接用 createHash 更清晰,但复用保证 hash 算法一致(sha256, 16 hex)。
  return scorerCacheKey(artifact, '');
}

// ───────────────────── contracts ─────────────────────

/**
 * 写入/更新一个契约版本(主键 = family + version)。
 * 重复写同一 (family, version) 时更新 yaml_text/tenant_id,但**不会用 null 覆盖已有谱系**:
 * 未传 parent_version / diff_summary 时保留库中原值(persistScoreRun 每次评分都会调用本函数)。
 */
export function insertContract(db: DB, r: ContractRecordIn): void {
  const c = ContractRecordInput.parse(r);
  db.prepare(
    `INSERT INTO contracts (family, version, yaml_text, parent_version, diff_summary, tenant_id, created_at)
     VALUES (@family, @version, @yaml_text, @parent_version, @diff_summary, @tenant_id, datetime('now'))
     ON CONFLICT (family, version) DO UPDATE SET
       yaml_text = excluded.yaml_text,
       parent_version = COALESCE(excluded.parent_version, contracts.parent_version),
       diff_summary = COALESCE(excluded.diff_summary, contracts.diff_summary),
       tenant_id = excluded.tenant_id`
  ).run({
    family: c.family,
    version: c.version,
    yaml_text: c.yaml_text,
    parent_version: c.parent_version ?? null,
    diff_summary: c.diff_summary ?? null,
    tenant_id: c.tenant_id ?? 'default',
  });
}

const CONTRACT_COLS = 'family, version, yaml_text, parent_version, diff_summary';

export function getContract(db: DB, family: string, version: number | string): ContractRecord | undefined {
  return db.prepare(`SELECT ${CONTRACT_COLS} FROM contracts WHERE family = ? AND version = ?`)
    .get(family, normalizeContractVersion(version)) as ContractRecord | undefined;
}

/** 列出契约(可按族过滤),按族、再按版本号数值顺序升序(1.9 < 1.10 < 2)。 */
export function listContracts(db: DB, family?: string): ContractRecord[] {
  const rows = (family === undefined
    ? db.prepare(`SELECT ${CONTRACT_COLS} FROM contracts`).all()
    : db.prepare(`SELECT ${CONTRACT_COLS} FROM contracts WHERE family = ?`).all(family)) as ContractRecord[];
  return rows.sort((a, b) =>
    a.family.localeCompare(b.family) || a.version.localeCompare(b.version, 'en', { numeric: true }));
}

// ───────────────────── score_runs ─────────────────────

/**
 * P4.2: append-only 历史(不再 INSERT OR REPLACE)。
 * 同工件同契约多次评分全留,审计可追溯重评分。
 * actor_id/tenant_id 由调用方传入(P4.1 不传时默认 'system'/'default',向后兼容)。
 */
export function insertScoreRun(
  db: DB,
  artifact: unknown,
  contract: ContractRef,
  report: ScoreReport,
  actorId: string = 'system',
  tenantId: string = 'default'
): void {
  const { family, version } = ref(contract);
  const hash = artifactHash(artifact);
  const judgeScore = report.judge ? report.judge.overall_score : null;
  db.prepare(
    `INSERT INTO score_runs (artifact_hash, contract_family, contract_version, report_json, det_score, judge_score, actor_id, tenant_id, created_at)
     VALUES (@hash, @family, @version, @report, @det, @judge, @actor, @tenant, datetime('now'))`
  ).run({
    hash,
    family,
    version,
    report: JSON.stringify(report),
    det: report.deterministic.deterministic_score,
    judge: judgeScore,
    actor: actorId,
    tenant: tenantId,
  });
}

/**
 * 取某工件+某契约的评分报告。
 * P4.2 append-only 后同 (artifact, contract) 可有多条 — 取最新一条。
 */
export function getScoreRun(
  db: DB,
  artifact: unknown,
  contract: ContractRef
): ScoreReport | undefined {
  const { family, version } = ref(contract);
  const row = db.prepare(
    `SELECT report_json FROM score_runs WHERE artifact_hash = ? AND contract_family = ? AND contract_version = ?
     ORDER BY created_at DESC, id DESC LIMIT 1`
  ).get(artifactHash(artifact), family, version) as { report_json: string } | undefined;
  return row ? (JSON.parse(row.report_json) as ScoreReport) : undefined;
}

// ───────────────────── ab_results ─────────────────────

/** champion 与 challenger 是同一契约族的两个版本。 */
export function insertABResult(
  db: DB,
  family: string,
  championVersion: number | string,
  challengerVersion: number | string,
  result: ABResult
): void {
  db.prepare(
    `INSERT INTO ab_results (family, champion_version, challenger_version, tau_champ, tau_chall, verdict, created_at)
     VALUES (@family, @champ, @chall, @tauC, @tauH, @verdict, datetime('now'))`
  ).run({
    family,
    champ: normalizeContractVersion(championVersion),
    chall: normalizeContractVersion(challengerVersion),
    tauC: result.champion_tau,
    tauH: result.challenger_tau,
    verdict: result.verdict,
  });
}

export interface ABResultRow {
  family: string;
  champion_version: string;
  challenger_version: string;
  tau_champ: number;
  tau_chall: number;
  verdict: 'promote' | 'retain';
  created_at: string;
}

export function listABResults(db: DB): ABResultRow[] {
  return db.prepare(
    'SELECT family, champion_version, challenger_version, tau_champ, tau_chall, verdict, created_at FROM ab_results ORDER BY id DESC'
  ).all() as ABResultRow[];
}

// ───────────────────── proposals ─────────────────────

export type ProposalDim = 'state' | 'node_type' | 'schema' | 'distribution' | 'embedding';
export type GateDecision = 'pending' | 'approved' | 'rejected';

export function insertProposal(
  db: DB,
  artifact: unknown,
  contract: ContractRef,
  proposal: ExpansionProposal,
  actorId: string = 'system'
): void {
  const { family, version } = ref(contract);
  db.prepare(
    `INSERT INTO proposals (artifact_hash, contract_family, contract_version, dim, tokens_json, rationale, gate_decision, actor_id, created_at)
     VALUES (@hash, @family, @version, @dim, @tokens, @rationale, 'pending', @actor, datetime('now'))`
  ).run({
    hash: artifactHash(artifact),
    family,
    version,
    dim: proposal.dim as ProposalDim,
    tokens: JSON.stringify(proposal.tokens),
    rationale: proposal.rationale ?? null,
    actor: actorId,
  });
}

export function updateProposalGate(
  db: DB,
  proposalId: number,
  decision: GateDecision,
  approverId: string = 'system'
): void {
  // P4.2: 记谁审批 + 何时审批(RBAC 审计)
  db.prepare(
    `UPDATE proposals SET gate_decision = ?, approver_id = ?, decided_at = datetime('now') WHERE id = ?`
  ).run(decision, approverId, proposalId);
}

export function listPendingProposals(db: DB): Array<{
  id: number;
  artifact_hash: string;
  contract_family: string;
  contract_version: string;
  dim: ProposalDim;
  tokens: string[];
  rationale: string | null;
}> {
  const rows = db.prepare(
    'SELECT id, artifact_hash, contract_family, contract_version, dim, tokens_json, rationale FROM proposals WHERE gate_decision = ?'
  ).all('pending') as Array<{
    id: number;
    artifact_hash: string;
    contract_family: string;
    contract_version: string;
    dim: ProposalDim;
    tokens_json: string;
    rationale: string | null;
  }>;
  return rows.map(({ tokens_json, ...r }) => ({ ...r, tokens: JSON.parse(tokens_json) as string[] }));
}

// ───────────────────── P4.2 全量活动日志 ─────────────────────

/** 活动日志查询选项(全部可选,组合过滤)。 */
export interface ActivityLogOptions {
  tenantId?: string;   // 默认不过滤(查全租户;on-prem 单租户通常 'default')。只作用于 score_runs(proposals 无租户列)
  actorId?: string;    // 按"谁"过滤
  since?: string;      // ISO/datetime 起始(含)
  until?: string;      // ISO/datetime 截止(含)
  limit?: number;      // 默认 200
}

/** 活动日志条目:统一 score_runs + proposals 两种事件。 */
export interface ActivityLogEntry {
  at: string;                // created_at
  actor_id: string | null;
  event: 'score_run' | 'proposal';
  artifact_hash: string;
  contract_family: string;
  contract_version: string;
  // score_run 专属
  det_score?: number | null;
  judge_score?: number | null;
  // proposal 专属
  dim?: string;
  gate_decision?: string | null;
  approver_id?: string | null;
}

/**
 * 全量活动日志:score_runs(评分)+ proposals(提议/审批)按时间倒序合并。
 * 支持 tenant/actor/时间窗过滤。合并、排序、LIMIT 都在 SQL 里做(UNION ALL),
 * 只把最终的 limit 行拉回 JS — 两张表再大也不会全量进内存。
 */
export function listActivityLog(db: DB, opts: ActivityLogOptions = {}): ActivityLogEntry[] {
  const { tenantId, actorId, since, until } = opts;
  const limit = opts.limit ?? 200;
  const window = `${since ? 'AND created_at >= @since' : ''} ${until ? 'AND created_at <= @until' : ''}`;

  const sql = `
    SELECT created_at AS at, actor_id, 'score_run' AS event, artifact_hash, contract_family, contract_version,
           det_score, judge_score, NULL AS dim, NULL AS gate_decision, NULL AS approver_id, id
      FROM score_runs
     WHERE 1=1 ${tenantId ? 'AND tenant_id = @tenant' : ''} ${actorId ? 'AND actor_id = @actor' : ''} ${window}
    UNION ALL
    SELECT created_at AS at, actor_id, 'proposal' AS event, artifact_hash, contract_family, contract_version,
           NULL, NULL, dim, gate_decision, approver_id, id
      FROM proposals
     WHERE 1=1 ${actorId ? 'AND (actor_id = @actor OR approver_id = @actor)' : ''} ${window}
    ORDER BY at DESC, id DESC
    LIMIT @limit`;
  const rows = db.prepare(sql).all({
    tenant: tenantId ?? null, actor: actorId ?? null, since: since ?? null, until: until ?? null, limit,
  }) as Array<Omit<ActivityLogEntry, 'event'> & { event: ActivityLogEntry['event']; id: number }>;

  return rows.map(r => {
    const base = {
      at: r.at, actor_id: r.actor_id, event: r.event, artifact_hash: r.artifact_hash,
      contract_family: r.contract_family, contract_version: r.contract_version,
    };
    return r.event === 'score_run'
      ? { ...base, det_score: r.det_score, judge_score: r.judge_score }
      : { ...base, dim: r.dim, gate_decision: r.gate_decision, approver_id: r.approver_id };
  });
}

// ───────────────────── env_events (Live Env v1) ─────────────────────

import type { LiveEnvEvent } from '../env/types.js';

export interface EnvEventRow {
  id: string;
  run_id: string;
  scenario: string;
  kind: string;
  emitted_by: string;
  t_offset_ms: number;
  payload_json: string;
  applied: number;
  applied_iter: number | null;
  actor_id: string | null;
  created_at: string;
}

export function insertEnvEvent(
  db: DB,
  event: LiveEnvEvent,
  runId: string,
  actorId: string = 'system'
): void {
  // payload = 整个 event 减 envelope 的非 payload 字段已在 event 里;直接存整个 event JSON
  db.prepare(
    `INSERT INTO env_events (id, run_id, scenario, kind, emitted_by, t_offset_ms, payload_json, applied, applied_iter, actor_id, created_at)
     VALUES (@id, @run, @scn, @kind, @emit, @t, @payload, 0, NULL, @actor, datetime('now'))`
  ).run({
    id: event.id,
    run: runId,
    scn: event.scenario,
    kind: event.kind,
    emit: event.emitted_by,
    t: event.t_offset_ms,
    payload: JSON.stringify(event),
    actor: actorId,
  });
}

export function markEnvEventApplied(db: DB, eventId: string, iterIndex: number): void {
  db.prepare('UPDATE env_events SET applied = 1, applied_iter = ? WHERE id = ?')
    .run(iterIndex, eventId);
}

export function listEnvEvents(db: DB, runId: string): EnvEventRow[] {
  return db.prepare(
    'SELECT id, run_id, scenario, kind, emitted_by, t_offset_ms, payload_json, applied, applied_iter, actor_id, created_at FROM env_events WHERE run_id = ? ORDER BY t_offset_ms ASC'
  ).all(runId) as EnvEventRow[];
}
