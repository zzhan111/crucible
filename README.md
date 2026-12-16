# Crucible — 契约驱动合成引擎

> 当前状态：核心闭环 + P4 垂直场景与 Live Env + 架构瘦身加固已完成（77 测试文件 / 613 测试全绿，纯 TS 自研编排，零 Mastra 依赖，不 fork BigSet）

## 一句话立住

一群智能体不靠聊天、而靠一份可执行契约协同，自动发现缺陷、自动提分。

## 演进与验收状态

| 阶段 | 核心能力与验收 | 状态 |
|---|---|---|
| P0 | 三个真实 bug 被确定性 scorer 抓出，3 轮迭代闭环跑通 | ✅ |
| P1 | LLM judge 校准（Kendall τ ≥ 0.5）+ 黄金集 + 契约自演化闭环 | ✅ |
| P2 | `code_predicate` 沙箱 + 采集适配器 + MCP server + 演示页面 | ✅ |
| P3 | 契约自演化 A/B + LRU 缓存 + BigSet 生产级采集 + DSL v1 标准 | ✅ |
| P3.5 | SQLite 持久化 + 新颖度 v2（schema + distribution）+ 扩容黄金集（≥ 20）与审计脚本 | ✅ |
| P4.1–P4.2.5 | 审计轨迹落库与 JSON/Markdown/PDF 导出 + RBAC（4 角色）+ `users`/`sessions` 可插拔身份 | ✅ |
| P4.3–P4.6 | 跨族契约落地：财务尽调（`financial-v1`）+ 竞品情报深化（`intel-table-v1`） | ✅ |
| Live Env & Tier | 事件总线 + Replay/Record 双模 + L1/L2/L3 安全网 + HTTP/SSE + LLM 快慢分层 | ✅ |
| 架构瘦身与加固 | 移除未用 Mastra/SimpleAgent 空壳与死 `judge-cache`；MCP 鉴权 fail-closed；`contracts` 复合主键 `(family, version)` 迁移；编译器与 Judge 注册表化；补丁 `delete` 索引与沙箱预编译修复；LLM 客户端复用与超时 | ✅ |

## 快速开始

```bash
# 一键启动（前置检查 → 依赖 → .env → typecheck → test → demo:html）
npm start
# 等价：bash scripts/start.sh
# 真实 LLM 模式（需 .env 填好 OPENAI_API_KEY，会调计费 API）：
#   bash scripts/start.sh --llm

# 全量测试与类型检查
npm test
npm run typecheck

# 演示与监测脚本
npm run demo:html        # 生成五段式路演 HTML
npm run env:demo         # 启动 Live Env HTTP/SSE 回放服务（零 API key 可跑）
npm run env:record       # Live Env 真实 LLM 事件录制
npm run dd:financial     # 财务尽调红旗筛查示例
npm run intel:monitor    # 竞品情报监测示例

# MCP 服务与审计脚本
npm run mcp:serve        # 启动 MCP server（JSON-RPC over stdio）
npm run audit:golden     # 黄金集分布与覆盖率审计
npm run audit:trail      # 导出审计轨迹
```

> 手测 QA 清单：`docs/qa/handtest-startup.md`
> 常用环境变量：`OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL`（fast 档）/ `OPENAI_MODEL_SLOW`（slow 档）/ `OPENAI_TIMEOUT_MS`（默认 60000ms）；`CRUCIBLE_DB_PATH`（开启 SQLite 审计落库）；`CRUCIBLE_PROPOSAL_GIT_COMMIT=1`（显式开启提议自动 git commit，默认关闭）。

## 架构（纯 TS 自研编排 + 可扩展注册表，不 fork BigSet）

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 契约编译与外部输入                                                       │
│                                                                         │
│  YAML 契约 (3 族) ──▶ 契约编译器 (Zod · 注册表 · 预编译沙箱)             │
│  MCP (5 工具 · fail-closed RBAC) / 采集器 (BigSet · 重试限流清洗)        │
│  Live Env 事件流 (Replay/LLM · L1-L3 · 有界 EventBus · HTTP/SSE)         │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ CompiledScorer + 工件 + Actor + 轮间事件折叠
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 核心迭代闭环 · runCrucibleWorkflow（最多 3 轮，Δscore < 0.01 收敛）      │
│                                                                         │
│  确定性预评分 ──▶ Critic + Patch ──▶ 双层终评 Scorer ──▶ Curator v2     │
│  (baseScorer,     (Violation.tokens   (0.6 确定性 +       (schema/分布/ │
│   零 LLM)          + 索引安全补丁)     0.4 Judge 注册表)   差集新颖度)   │
│        ▲                                                      │         │
│        └────────── Δscore ≥ 0.01 且 < 3 轮：下一轮迭代 ───────┘         │
└───────────────────────────────────────────────────────────────┬─────────┘
                                                                │ 新颖提议
                                                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 契约自演化闭环                                                           │
│  Contract-Author (slow LLM, 按 artifact_family 动态生成)                 │
│    ──▶ Human Gate (RBAC 仅 admin/approver 审批 · 版本 +1)                │
│    ──▶ 校准与 A/B (Kendall τ · 冻结黄金集 ≥ 20) ──▶ promote / retain     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ 缓存 · LLM 调用 · 事务化落库与审计
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 底层支撑                                                                 │
│  SQLite 持久化与审计 (7 表 · 5 轮迁移 · (family, version) 复合主键 ·     │
│    SQL UNION ALL 活动日志 · JSON/MD/PDF 导出)                            │
│  LRU 缓存层 (scorer-cache · version + 契约内容指纹 · 10m TTL)            │
│  LLM 快慢分层 (Vercel ai + OpenAI 兼容 · 客户端复用 + AbortSignal 超时)  │
└─────────────────────────────────────────────────────────────────────────┘

final_score = deterministic_score * 0.6 + judge_overall * 0.4
```

## 核心组件

| 组件 | 文件 | 职责 |
|---|---|---|
| 多族契约 YAML | `contracts/{travel-sequence,intel-table,financial}-v1.yaml` | 跨 sequence / table / financial 族的可执行定义（字段 + 硬约束 + rubric） |
| Schema & Compiler | `src/contract/{schema,compiler,sandbox}.ts` | Zod 校验 + 可扩展注册表（`registerPredicate` / `registerRubric`）+ 预编译 `code_predicate` 沙箱 |
| 10 个内置谓词 | `src/predicates/` | continuity / state_mutex / time_budget / no_duplicate_state / no_empty_source / pricing_format / no_duplicate_competitor / stale_pricing / source_trust_floor / unit_consistency（输出结构化 `tokens`） |
| 6 个确定性 Rubric | `src/rubric/{cost_fit,source_trust,coverage,freshness,ratio_health,differentiator_density}.ts` | 零 LLM 确定性评分维度 |
| 4 个 Judge Rubric | `src/rubric/{routing,memorability,dining_fit,strategic_insight}.judge.ts` + `fanout.ts` | 通过 `registerJudge` 注册表并行派发 LLM 评估 |
| 双层终评与缓存 | `src/scorer/augmented.ts` + `src/cache/scorer-cache.ts` | 融合确定性（60%）+ Judge（40%），按契约内容指纹缓存 10 分钟 |
| Critic & Patch | `src/agents/critic.ts` + `src/patch/apply.ts` | 消费结构化违规 `tokens` 生成确定性补丁，按原始索引安全执行混合增删改 |
| Curator & 演化 | `src/curator/novelty_v2.ts` + `src/agents/{curator,contract-author,human-gate}.ts` + `src/proposals/write.ts` | 新颖度检测、按 `artifact_family` 提出契约 diff、RBAC 人工审批与提议落盘 |
| Workflow | `src/workflow/crucible.ts` | 最多 3 轮迭代回路，负责轮间事件折叠与内建审计 DB 生命周期管理 |
| Live Env | `src/env/` | Replay/Record 事件源、L1-L3 安全网、有界 `EventBus`、事件落库与 HTTP/SSE 实时推送 |
| LLM 快慢分层 | `src/llm/client.ts` | 复用 OpenAI 兼容客户端，fast/slow 分层路由，带 `AbortSignal` 超时控制 |
| MCP & RBAC | `src/mcp/` + `src/auth/` | JSON-RPC stdio 暴露 5 个工具，`session_token` 鉴权 fail-closed |
| SQLite 持久化与审计 | `src/persistence/` + `src/audit/export.ts` | 7 表 + 5 轮事务迁移（复合主键 + 谱系 upsert）与 JSON/Markdown/PDF 审计导出 |
| 扩容黄金集与校准 | `src/calibration/` + `src/ab/comparison.ts` + `src/fixtures/golden-set-expanded.ts` | ≥ 20 工件冻结黄金集、Kendall τ 校准与 Champion-Challenger A/B |

## 降级与安全策略

| 场景 | 策略 |
|---|---|
| 无 `OPENAI_API_KEY` | judge 返回 neutral `0.5`（`strategic_insight` 用结构近似分），workflow 仍可跑通 |
| 未配置 `OPENAI_MODEL_SLOW` | 慢脑自动降级至 `OPENAI_MODEL`（fast 档）并仅告警一次 |
| LLM 超时或返回非数字 | 默认 60s（`OPENAI_TIMEOUT_MS` 可配）中止并返回 `null`，`parseJudgeScore` 降级 `0.5` |
| `isolated-vm` 未安装 | 降级 `node:vm` 预编译沙箱；脚本异常/超时返回 `code_predicate_sandbox_error` 硬违规（不假绿） |
| MCP 无效 `session_token` | fail-closed 直接拒绝请求，不降级为 `admin` |
| `writeProposal` 默认行为 | 仅写提议文件，不自动执行 `git commit`（需自动提交设 `CRUCIBLE_PROPOSAL_GIT_COMMIT=1`） |
| `CRUCIBLE_DB_PATH` 未设置 | 跳过持久化落库；测试默认使用 SQLite `:memory:` |

## 设计文档

- Spec: `docs/superpowers/specs/crucible-p{0,1,2,3,3.5}-spec.md`
- 决议: `docs/decisions/mastra-p3-evaluation.md` (v2) + `bigset-fork-evaluation.md`
- 治理: `docs/governance/frozen-golden-set.md`
- QA: `docs/qa/qa-report-crucible-p{0,1,2,3,3.5}-*.md`
- DSL: `docs/dsl-standard/crucible-dsl-v1.md`
- Context checkpoints: `~/.gstack/projects/traveller.crucible-dev/checkpoints/`

## License

AGPL-3.0(PRD v1.2 §3 决议;P3.5 §2.1.2 永久走 adapter 模式不 fork BigSet,
引擎可独立 MIT/AGPL 二选一,ToB 靠"引擎开源 / 契约私有"分层)

