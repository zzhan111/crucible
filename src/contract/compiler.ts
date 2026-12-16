import type { Contract, HardConstraint } from './schema.js';
import type { Artifact, Predicate, Violation } from '../predicates/types.js';
import type { DeterministicRubric } from '../rubric/types.js';
import type { Scorer, ScoreReport } from '../scorer/types.js';
import { continuity } from '../predicates/continuity.js';
import { makeStateMutex } from '../predicates/state_mutex.js';
import { timeBudget } from '../predicates/time_budget.js';
import { noDuplicateState } from '../predicates/no_duplicate_state.js';
import { noEmptySource } from '../predicates/no_empty_source.js';
import { pricingFormat } from '../predicates/pricing_format.js';
import { noDuplicateCompetitor } from '../predicates/no_duplicate_competitor.js';
import { makeStalePricing } from '../predicates/stale_pricing.js'; // P4.6 intel 深化
import { sourceTrustFloor } from '../predicates/source_trust_floor.js';
import { unitConsistency } from '../predicates/unit_consistency.js';
import { makeSandboxedPredicate } from './sandbox.js';
import { costFit } from '../rubric/cost_fit.js';
import { sourceTrust } from '../rubric/source_trust.js';
import { coverage } from '../rubric/coverage.js';
import { freshness } from '../rubric/freshness.js';
import { ratioHealth } from '../rubric/ratio_health.js'; // P4.3 财务尽调
import { differentiatorDensity } from '../rubric/differentiator_density.js'; // P4.6 intel 深化

const HARD_VIOLATION_PENALTY = 0.15;

export interface CompiledScorer extends Scorer {
  deterministicPredicateCount: number;
  deterministicRubricCount: number;
  /**
   * 编译期告警:契约里有 declarative constraint id / deterministic rubric dim
   * 未注册到 compiler,或 state_mutex 注册但 mutex 字段缺失。
   *
   * **跳过是 forward-compat 设计**(DSL §5.4):新版契约加新约束,旧编译器忽略不崩。
   * 但跳过应"可观测",而非悄无声息 — warnings 让上层(审计/测试/CI)能查到漏装。
   *
   * 不抛错以保持 forward compat;同步 console.warn 立即可见。
   */
  warnings: string[];
}

/**
 * 谓词工厂:按契约里的声明式约束构造 Predicate。
 * 约束字段无效时返回 `{ skip }`,compiler 把 skip 文案记入 warnings 并跳过该约束。
 */
export type PredicateFactory = (constraint: HardConstraint) => Predicate | { skip: string };

const predicateRegistry = new Map<string, PredicateFactory>();
const rubricRegistry = new Map<string, DeterministicRubric>();

/** 注册声明式约束 id → 谓词工厂。同 id 重复注册时后注册者覆盖。 */
export function registerPredicate(id: string, factory: PredicateFactory): void {
  predicateRegistry.set(id, factory);
}

/** 注册 deterministic rubric dim → rubric 函数。同 dim 重复注册时后注册者覆盖。 */
export function registerRubric(dim: string, rubric: DeterministicRubric): void {
  rubricRegistry.set(dim, rubric);
}

// 默认注册:旅行序列族
registerPredicate('continuity', () => continuity);
registerPredicate('state_mutex', c =>
  c.type === 'declarative' && c.mutex && c.mutex.length >= 2
    ? makeStateMutex(c.mutex)
    // 注册了 id 但 mutex 字段无效 — 这是契约错误,不是 forward compat
    : { skip: 'state_mutex constraint declared but mutex field missing or has <2 tokens; skipped' });
registerPredicate('time_budget', () => timeBudget);
registerPredicate('no_duplicate_state', () => noDuplicateState);
// P1 §2.8 跨族探针:情报表族谓词
registerPredicate('no_empty_source', () => noEmptySource);
registerPredicate('pricing_format', () => pricingFormat);
registerPredicate('no_duplicate_competitor', () => noDuplicateCompetitor);
// P4.6 §1 intel 深化:陈旧定价 / 来源地板 / 单位一致性(stale_pricing 每次编译新建实例)
registerPredicate('stale_pricing', () => makeStalePricing());
registerPredicate('source_trust_floor', () => sourceTrustFloor);
registerPredicate('unit_consistency', () => unitConsistency);

registerRubric('cost_fit', costFit);
registerRubric('source_trust', sourceTrust);
// P1 §2.8 跨族探针:情报表族 rubric
registerRubric('coverage', coverage);
registerRubric('freshness', freshness);
// P4.3 财务尽调:综合比率健康度
registerRubric('ratio_health', ratioHealth);
// P4.6 §2 intel 深化:差异点密度
registerRubric('differentiator_density', differentiatorDensity);

/**
 * compileContract: Contract → Scorer。
 * 声明式约束按 id 查 predicateRegistry,deterministic rubric 按 dim 查 rubricRegistry;
 * code_predicate 用沙箱动态加载(P2 §2.1)。judge/proxy+judge rubric 由 fanoutJudges 处理。
 * 新业务域用 registerPredicate / registerRubric 扩展,不需要改本文件。
 *
 * P4.6.1 告警:未注册的 declarative id / deterministic dim 仍跳过(forward compat),
 * 但收集到 warnings + console.warn,让漏装可观测(评估发现的静默失败问题)。
 */
export function compileContract(contract: Contract): CompiledScorer {
  const warnings: string[] = [];
  const warn = (w: string) => {
    warnings.push(w);
    console.warn(`[compiler] ${w}`);
  };
  const predicates: Predicate[] = [];
  for (const c of contract.hard_constraints) {
    if (c.type === 'code_predicate') {
      predicates.push(makeSandboxedPredicate(c.impl));
      continue;
    }
    const factory = predicateRegistry.get(c.id);
    if (!factory) {
      // 未知 declarative 约束:forward compat 跳过,但告警(可观测)
      warn(`unknown declarative constraint id "${c.id}"; skipped (forward compat — register a predicate via registerPredicate() to activate)`);
      continue;
    }
    const built = factory(c);
    if (typeof built === 'function') predicates.push(built);
    else warn(built.skip);
  }

  const rubrics: DeterministicRubric[] = [];
  for (const r of contract.rubric) {
    if (r.mode !== 'deterministic') continue;
    const rubric = rubricRegistry.get(r.dim);
    if (rubric) rubrics.push(rubric);
    // 未知 deterministic dim:forward compat 跳过,但告警
    else warn(`unknown deterministic rubric dim "${r.dim}"; skipped (forward compat — register a rubric via registerRubric() to activate)`);
  }

  return {
    deterministicPredicateCount: predicates.length,
    deterministicRubricCount: rubrics.length,
    warnings,
    score(artifact: Artifact): ScoreReport {
      const allViolations: Violation[] = [];
      for (const p of predicates) allViolations.push(...p(artifact));
      const hardViolations = allViolations.filter(v => v.severity === 'hard');
      const rubricScores = rubrics.map(r => r(artifact));
      // P1 修复: deterministic_score = violation_penalty * rubric_avg
      // 之前只算 violation penalty(所有无违规工件 = 1.0,无法区分质量)。
      // 现在乘以 deterministic rubric 平均值(source_trust + cost_fit),
      // 让 source/cost 差异体现在 det_score 中(judge 校准才有区分度)。
      const rubricAvg = rubricScores.length > 0
        ? rubricScores.reduce((acc, r) => acc + r.score, 0) / rubricScores.length
        : 1.0;
      const violationFactor = Math.max(0, 1 - hardViolations.length * HARD_VIOLATION_PENALTY);
      const deterministicScore = Math.max(0, violationFactor * rubricAvg);
      return {
        deterministic: {
          violations: allViolations,
          rubric_scores: rubricScores,
          hard_violation_count: hardViolations.length,
          deterministic_score: deterministicScore,
        },
        judge: null,
        final_score: deterministicScore,
      };
    },
  };
}
