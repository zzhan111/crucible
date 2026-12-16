/**
 * P4.1 — 持久化写接入(audit sink)。
 *
 * P3.5 建好了 persistence 层(4 表 + repository),但**生产代码从不落库**。
 * 本模块把"打分结果落库"封装成一处薄调用,供 workflow 接入,产出真实审计轨迹。
 *
 * 契约版本规范化:落库前把 metadata.version 规范化为 TEXT(如 '1' / '1.1' / '1.2.0'),
 * 与 contracts 的 (family, version) 复合主键对齐。无 metadata.version → '1'。
 *
 * spec ref: docs/superpowers/specs/crucible-p3.5-spec.md §2.2
 *           PRD v1.2 §6 审计轨迹(出处+分数=可辩护)
 */
import { stringify as stringifyYaml } from 'yaml';
import type { DB } from './db.js';
import type { Contract } from '../contract/schema.js';
import type { ScoreReport } from '../scorer/types.js';
import type { Actor } from '../auth/rbac.js';
import { SYSTEM_ACTOR } from '../auth/rbac.js';
import { insertContract, insertScoreRun, insertEnvEvent, markEnvEventApplied, normalizeContractVersion } from './repositories.js';
import type { LiveEnvEvent } from '../env/types.js';

type ContractWithMeta = Contract & { metadata?: { version?: unknown } };

/**
 * 从 contract.metadata.version 解析出持久化用的规范化版本号。
 * - 无 metadata → '1'(默认基线版本,对应 travel-sequence-v1.yaml 无 metadata 块的情况)
 * - 有但非法(NaN / 0 / 负数 / 非版本格式)→ 抛错,不静默写脏数据
 */
export function resolveContractVersion(contract: Contract): string {
  const raw = (contract as ContractWithMeta).metadata?.version;
  if (raw === undefined || raw === null) return '1';
  try {
    return normalizeContractVersion(raw);
  } catch (err) {
    throw new Error(`resolveContractVersion: ${(err as Error).message}`);
  }
}

/**
 * 把一次打分结果落库(contract + score_run 都写)。
 *
 * - 先 insertContract:按 (family, version) upsert。不传 parent_version/diff_summary,
 *   已由 human-gate 流程记录的演化谱系原样保留(不会被 null 覆盖)。
 * - 再 insertScoreRun(P4.2 append-only — 同工件同契约多次评分全留)
 *
 * P4.2: actor 记"谁触发这次评分"(audit 用)。未传 → SYSTEM_ACTOR(system/admin,向后兼容)。
 * 调用方负责传入有效 db(由 openAuditDB() 决定是否落库)。
 */
export function persistScoreRun(
  db: DB,
  artifact: unknown,
  contract: Contract,
  report: ScoreReport,
  actor: Actor = SYSTEM_ACTOR
): void {
  const ref = { family: contract.artifact_family, version: resolveContractVersion(contract) };
  insertContract(db, { ...ref, yaml_text: stringifyYaml(contract) });
  insertScoreRun(db, artifact, ref, report, actor.id);
}

// ───────────────────── Live Env v1: env_events sink ─────────────────────
// spec ref: 2026-06-30-crucible-live-env-design.md §7.3

/**
 * 把一个 env 事件落库(applied=0)。publish 时调用。
 * runId 串起整条轨迹(同一次 startLiveEnv 共享)。
 */
export function persistEnvEvent(
  db: DB,
  event: LiveEnvEvent,
  runId: string,
  actor: Actor = SYSTEM_ACTOR
): void {
  insertEnvEvent(db, event, runId, actor.id);
}

/**
 * consume 真折叠后回填 applied=1 + applied_iter。
 * 审计能看到"环境吐过、但被忽略"的事件(MIRA 论文未做到这一层)。
 */
export function markApplied(db: DB, eventId: string, iterIndex: number): void {
  markEnvEventApplied(db, eventId, iterIndex);
}
