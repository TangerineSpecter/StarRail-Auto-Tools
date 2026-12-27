/**
 * Expected perfection change if substats were fully rerolled (analytical average).
 */

import { SUBSTAT_KEYS, SUBSTAT_LINE_WEIGHT, effectiveWeight, type SubstatKey } from "./tables";
import { maxWeightedRolls, scoreRelic, type ScoreRelicInput } from "./score";

export interface RerollPotentialResult {
  currentPerfectionPct: number;
  expectedPerfectionPct: number;
  deltaPct: number;
  summary: string;
}

// Exact marginal inclusion probability P(sub ∈ S | mainStat) via exact 4-draw without-replacement DP:
// P(k ∈ S) = 1 - P(k ∉ S), computed in O(|pool| * |pool|) once per mainStat instead of 495*24 permutations.
const EXPECTED_ROLL_FACTOR = (1 + 5 / 4) * 0.9;
const marginalProbsByMainCache = new Map<string, ReadonlyArray<[SubstatKey, number]>>();

function getMarginalProbs(mainStat: string): ReadonlyArray<[SubstatKey, number]> {
  const cached = marginalProbsByMainCache.get(mainStat);
  if (cached) return cached;
  const pool = SUBSTAT_KEYS.filter((key) => key !== mainStat);
  const ws = pool.map((k) => SUBSTAT_LINE_WEIGHT[k] ?? 0);
  // Distinct weights are {4, 6, 8, 10}; group counts give a tiny exact DP state space.
  const uniqueW = [...new Set(ws)].sort((a, b) => a - b);
  const baseCounts = uniqueW.map((w) => ws.filter((x) => x === w).length);
  const memo = new Map<number, number>();
  const probHitTracked = (counts: number[], targetG: number, draws: number): number => {
    if (draws === 0 || counts[targetG]! <= 0) return 0;
    let remW = 0;
    let key = targetG * 8 + draws;
    for (let g = 0; g < uniqueW.length; g += 1) {
      remW += counts[g]! * uniqueW[g]!;
      key = key * 8 + counts[g]!;
    }
    if (remW <= 0) return 0;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let ans = uniqueW[targetG]! / remW;
    for (let g = 0; g < uniqueW.length; g += 1) {
      const others = g === targetG ? counts[g]! - 1 : counts[g]!;
      if (others <= 0) continue;
      counts[g] -= 1;
      ans += ((others * uniqueW[g]!) / remW) * probHitTracked(counts, targetG, draws - 1);
      counts[g] += 1;
    }
    memo.set(key, ans);
    return ans;
  };
  const groupProb = uniqueW.map((_, g) => probHitTracked(baseCounts.slice(), g, 4));
  const entries: Array<[SubstatKey, number]> = pool.map((key, i) => [
    key,
    groupProb[uniqueW.indexOf(ws[i]!)]! * EXPECTED_ROLL_FACTOR,
  ]);
  marginalProbsByMainCache.set(mainStat, entries);
  return entries;
}

/**
 * Approximate expected weighted rolls after a full substat reroll on a 5★ piece.
 * Exact closed-form via linearity of expectation over cached marginal opener probabilities.
 */
export function expectedWeightedRollsAfterReroll(
  mainStat: string,
  weights: Record<string, number>,
): number {
  let sum = 0;
  for (const [key, factor] of getMarginalProbs(mainStat)) {
    sum += factor * effectiveWeight(key, weights);
  }
  return sum;
}

export function rerollPotential(
  relic: ScoreRelicInput,
  weights: Record<string, number>,
): RerollPotentialResult {
  const scored = scoreRelic(relic, weights);
  const maxRolls = maxWeightedRolls(relic.mainStat, weights);
  const expectedRolls = expectedWeightedRollsAfterReroll(relic.mainStat, weights);
  const currentPerfectionPct = scored.perfectionPct;
  const expectedPerfectionPct = maxRolls > 0 ? Math.min(100, (expectedRolls / maxRolls) * 100) : 0;
  const deltaPct = expectedPerfectionPct - currentPerfectionPct;
  let summary = "重塑期望接近当前水平。";
  if (deltaPct <= -10) summary = "重塑大概率变差，不建议。";
  else if (deltaPct <= -3) summary = "重塑平均略差，谨慎使用。";
  else if (deltaPct >= 10) summary = "重塑平均明显提升，可考虑。";
  else if (deltaPct >= 3) summary = "重塑平均略有提升。";

  return {
    currentPerfectionPct,
    expectedPerfectionPct,
    deltaPct,
    summary,
  };
}
