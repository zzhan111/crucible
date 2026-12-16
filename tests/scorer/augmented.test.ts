import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadContract } from '../../src/contract/validate.js';
import { compileContract } from '../../src/contract/compiler.js';
import { createJudgeAugmentedScorer } from '../../src/scorer/augmented.js';
import { getScorerCache } from '../../src/cache/scorer-cache.js';
import { hk3dayBuggy } from '../../src/fixtures/hk-3day-buggy.js';
import { hk3dayGolden } from '../../src/fixtures/hk-3day-golden.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTRACT_PATH = join(__dirname, '..', '..', 'contracts', 'travel-sequence-v1.yaml');

describe('JudgeAugmentedScorer', () => {
  beforeEach(() => {
    delete process.env.OPENAI_API_KEY;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('produces ScoreReport with judge populated (neutral when no API key)', async () => {
    const contract = loadContract(CONTRACT_PATH);
    const baseScorer = compileContract(contract);
    const scorer = createJudgeAugmentedScorer(baseScorer, contract);
    const report = await scorer.score(hk3dayGolden);
    expect(report.judge).not.toBeNull();
    expect(report.judge!.rubric_scores).toHaveLength(3);
    const dims = report.judge!.rubric_scores.map(r => r.dim);
    expect(dims).toContain('routing');
    expect(dims).toContain('memorability');
    expect(dims).toContain('dining_fit');
    // neutral 0.5 each (no API key)
    expect(report.judge!.overall_score).toBeCloseTo(0.5, 2);
  });

  it('final_score = deterministic*0.6 + judge*0.4', async () => {
    const contract = loadContract(CONTRACT_PATH);
    const baseScorer = compileContract(contract);
    const scorer = createJudgeAugmentedScorer(baseScorer, contract);
    const report = await scorer.score(hk3dayGolden);
    const expected = report.deterministic.deterministic_score * 0.6 + report.judge!.overall_score * 0.4;
    expect(report.final_score).toBeCloseTo(expected, 4);
  });

  it('cache does not leak scores between same-version contracts with different content', async () => {
    getScorerCache().clear();
    const contract = loadContract(CONTRACT_PATH);
    const strict = createJudgeAugmentedScorer(compileContract(contract), contract);
    const strictReport = await strict.score(hk3dayBuggy);
    expect(strictReport.deterministic.hard_violation_count).toBeGreaterThan(0);

    // 同为 v1、未升版本,只去掉硬约束
    const relaxedContract = { ...contract, hard_constraints: [] };
    const relaxed = createJudgeAugmentedScorer(compileContract(relaxedContract), relaxedContract);
    const relaxedReport = await relaxed.score(hk3dayBuggy);
    expect(relaxedReport.deterministic.hard_violation_count).toBe(0);

    // 同契约内容第二次打分仍命中缓存(同一对象)
    expect(await strict.score(hk3dayBuggy)).toBe(strictReport);
  });

  it('buggy scores lower than golden (deterministic violations dominate)', async () => {
    const contract = loadContract(CONTRACT_PATH);
    const baseScorer = compileContract(contract);
    const scorer = createJudgeAugmentedScorer(baseScorer, contract);
    const golden = await scorer.score(hk3dayGolden);
    const buggy = await scorer.score(hk3dayBuggy);
    expect(buggy.final_score).toBeLessThan(golden.final_score);
  });

  it('judge overall_score = weighted avg of judge rubric scores (normalized to judge dims)', async () => {
    const contract = loadContract(CONTRACT_PATH);
    const baseScorer = compileContract(contract);
    const scorer = createJudgeAugmentedScorer(baseScorer, contract);
    const report = await scorer.score(hk3dayGolden);
    const weights = { routing: 0.25, memorability: 0.25, dining_fit: 0.15 };
    let expected = 0;
    let weightSum = 0;
    for (const r of report.judge!.rubric_scores) {
      const w = weights[r.dim as keyof typeof weights] ?? 0;
      expected += r.score * w;
      weightSum += w;
    }
    expected = expected / weightSum;
    expect(report.judge!.overall_score).toBeCloseTo(expected, 4);
  });
});
