import type { Contract } from '../contract/schema.js';
import type { Artifact } from '../predicates/types.js';
import type { RubricScore } from './types.js';
import type { JudgeContext, JudgeRubric } from './judge-types.js';
import { routingJudge, routingProxy } from './routing.judge.js';
import { memorabilityJudge } from './memorability.judge.js';
import { diningFitJudge } from './dining_fit.judge.js';
import { strategicInsightJudge } from './strategic_insight.judge.js'; // P4.6 intel 深化

const judgeRegistry = new Map<string, JudgeRubric>();

/** 注册 judge/proxy+judge rubric dim → judge 函数。同 dim 重复注册时后注册者覆盖。 */
export function registerJudge(dim: string, judge: JudgeRubric): void {
  judgeRegistry.set(dim, judge);
}

registerJudge('routing', routingJudge);
registerJudge('memorability', memorabilityJudge);
registerJudge('dining_fit', diningFitJudge);
registerJudge('strategic_insight', strategicInsightJudge); // P4.6 intel 深化

/**
 * fanoutJudges: 共享的 judge fan-out 逻辑(eng-review A3 DRY 修复)。
 * Task 4 JudgeAugmentedScorer 和 Task 9 judgeFanOut Agent 都调用此函数,
 * 避免两处重复实现 judge 派发逻辑。
 *
 * 输入:artifact + contract(含 judge/proxy+judge rubric 定义)
 * 输出:并行跑所有已注册 judge rubric 的 RubricScore[];未注册的 dim 跳过。
 * 新业务域用 registerJudge 扩展。
 */
export async function fanoutJudges(
  artifact: Artifact,
  contract: Contract
): Promise<RubricScore[]> {
  const judgeDims = contract.rubric.filter(r => r.mode === 'judge' || r.mode === 'proxy+judge');
  const promises: Promise<RubricScore>[] = [];
  for (const r of judgeDims) {
    const judge = judgeRegistry.get(r.dim);
    if (!judge) continue;
    const ctx: JudgeContext = {
      artifact,
      dim: r.dim,
      weight: r.weight,
      proxy_value: r.mode === 'proxy+judge' ? routingProxy(artifact) : undefined,
    };
    promises.push(judge(ctx));
  }
  return Promise.all(promises);
}
