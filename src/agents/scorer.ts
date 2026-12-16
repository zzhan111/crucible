import type { Contract } from '../contract/schema.js';
import type { CompiledScorer } from '../contract/compiler.js';
import type { Artifact } from '../predicates/types.js';
import type { ScoreReport } from '../scorer/types.js';
import { createJudgeAugmentedScorer } from '../scorer/augmented.js';

export async function scorerRun(
  artifact: Artifact,
  baseScorer: CompiledScorer,
  contract: Contract
): Promise<ScoreReport> {
  console.log('[Scorer] scoring artifact (deterministic + judge fan-out)');
  const augmented = createJudgeAugmentedScorer(baseScorer, contract);
  return augmented.score(artifact);
}
