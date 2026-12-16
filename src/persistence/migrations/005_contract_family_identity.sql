-- migration v5: 契约身份改为 (family, version),版本号改为规范化 TEXT。
--
-- 修复:
-- 1. 001 里 contracts 只有 `version INTEGER PRIMARY KEY`,不同契约族的同号版本
--    (旅行 v1 / 财务 v1)同库互相覆盖。现在主键 = (family, version)。
-- 2. version 是 INTEGER,装不下 intel-table-v1.yaml 的 `1.1` 或语义版本 `1.2.0`。
--    现在存 TEXT(由 repositories.normalizeContractVersion 规范化,如 '1' / '1.1' / '2.0.0-rc.1')。
-- 3. 引用 contracts 的子表(score_runs / ab_results / proposals)外键改成复合键,
--    各自补上契约族列。
--
-- SQLite 不能就地改主键/外键,按官方 12 步重建:建新表 → 拷数据 → 删旧表 → 改名 → 重建索引。
-- db.ts migrate() 在关闭 foreign_keys 的事务里执行本脚本,结束前跑 foreign_key_check。
--
-- 已知限制:旧库里已被跨族覆盖的契约行无法恢复;旧 score_runs 的族取自迁移时
-- contracts 表里该版本号对应的那一行。

CREATE TABLE contracts_v5 (
  family TEXT NOT NULL,                   -- artifact_family(如 'sequence' / 'table' / 'financial')
  version TEXT NOT NULL,                  -- 规范化版本号(如 '1' / '1.1' / '2.0.0')
  yaml_text TEXT NOT NULL,                -- 完整 Contract YAML 文本
  parent_version TEXT,                    -- 同族上一版本号(首版为 NULL)
  diff_summary TEXT,                      -- 与父版本的 diff 摘要
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (family, version),
  FOREIGN KEY (family, parent_version) REFERENCES contracts(family, version)
);
INSERT INTO contracts_v5 (family, version, yaml_text, parent_version, diff_summary, tenant_id, created_at)
  SELECT c.family, CAST(c.version AS TEXT), c.yaml_text,
         -- 父版本必须同族;旧库单列主键下可能指向别族的行,这种谱系无效,置空
         CASE WHEN EXISTS (SELECT 1 FROM contracts p WHERE p.version = c.parent_version AND p.family = c.family)
              THEN CAST(c.parent_version AS TEXT) END,
         c.diff_summary, c.tenant_id, c.created_at
  FROM contracts c;

CREATE TABLE score_runs_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_hash TEXT NOT NULL,
  contract_family TEXT NOT NULL,          -- 打分时用的契约族
  contract_version TEXT NOT NULL,         -- 打分时用的契约版本
  report_json TEXT NOT NULL,
  det_score REAL NOT NULL,
  judge_score REAL,
  actor_id TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (contract_family, contract_version) REFERENCES contracts(family, version)
);
INSERT INTO score_runs_v5 (id, artifact_hash, contract_family, contract_version, report_json, det_score, judge_score, actor_id, tenant_id, created_at)
  SELECT s.id, s.artifact_hash, c.family, CAST(s.contract_version AS TEXT), s.report_json, s.det_score, s.judge_score, s.actor_id, s.tenant_id, s.created_at
  FROM score_runs s LEFT JOIN contracts c ON c.version = s.contract_version;

CREATE TABLE ab_results_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family TEXT NOT NULL,                   -- champion 与 challenger 同族
  champion_version TEXT NOT NULL,
  challenger_version TEXT NOT NULL,
  tau_champ REAL NOT NULL,
  tau_chall REAL NOT NULL,
  verdict TEXT NOT NULL CHECK(verdict IN ('promote','retain')),
  actor_id TEXT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (family, champion_version) REFERENCES contracts(family, version),
  FOREIGN KEY (family, challenger_version) REFERENCES contracts(family, version)
);
INSERT INTO ab_results_v5 (id, family, champion_version, challenger_version, tau_champ, tau_chall, verdict, actor_id, tenant_id, created_at)
  SELECT a.id, c.family, CAST(a.champion_version AS TEXT), CAST(a.challenger_version AS TEXT), a.tau_champ, a.tau_chall, a.verdict, a.actor_id, a.tenant_id, a.created_at
  FROM ab_results a LEFT JOIN contracts c ON c.version = a.champion_version;

CREATE TABLE proposals_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact_hash TEXT NOT NULL,
  contract_family TEXT NOT NULL,          -- 检测时所用契约族
  contract_version TEXT NOT NULL,         -- 检测时所用契约版本
  dim TEXT NOT NULL CHECK(dim IN ('state','node_type','schema','distribution','embedding')),
  tokens_json TEXT NOT NULL,
  rationale TEXT,
  gate_decision TEXT CHECK(gate_decision IN ('pending','approved','rejected')),
  approver_id TEXT,
  decided_at TEXT,
  actor_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (contract_family, contract_version) REFERENCES contracts(family, version)
);
INSERT INTO proposals_v5 (id, artifact_hash, contract_family, contract_version, dim, tokens_json, rationale, gate_decision, approver_id, decided_at, actor_id, created_at)
  SELECT p.id, p.artifact_hash, c.family, CAST(p.contract_version AS TEXT), p.dim, p.tokens_json, p.rationale, p.gate_decision, p.approver_id, p.decided_at, p.actor_id, p.created_at
  FROM proposals p LEFT JOIN contracts c ON c.version = p.contract_version;

DROP TABLE score_runs;
DROP TABLE ab_results;
DROP TABLE proposals;
DROP TABLE contracts;
ALTER TABLE contracts_v5 RENAME TO contracts;
ALTER TABLE score_runs_v5 RENAME TO score_runs;
ALTER TABLE ab_results_v5 RENAME TO ab_results;
ALTER TABLE proposals_v5 RENAME TO proposals;

-- 重建 002 的索引(随旧表删除)
CREATE INDEX idx_score_runs_tenant_artifact_time ON score_runs(tenant_id, artifact_hash, created_at DESC);
CREATE INDEX idx_score_runs_created_at ON score_runs(created_at);
CREATE INDEX idx_proposals_gate ON proposals(gate_decision);
-- 活动日志 SQL 侧按时间倒序 + LIMIT
CREATE INDEX idx_proposals_created_at ON proposals(created_at);
