/**
 * Analytical Estimated TBP (approximate, documented).
 * Enumerates initial substat combinations and upgrade multisets without
 * full 0.8/0.9/1.0 convolution for each upgrade (mid quality 0.9 used for upgrades).
 */

import {
  P_FOUR_LINER,
  P_THREE_LINER,
  SUBSTAT_KEYS,
  SUBSTAT_LINE_WEIGHT,
  TBP_PER_DAY,
  TBP_PER_RELIC,
  TOTAL_SUBSTAT_LINE_WEIGHT,
  effectiveWeight,
  probabilityOfMain,
  type SubstatKey,
} from "./tables";
import { maxWeightedRolls, scoreRelic, type RelicScoreResult, type ScoreRelicInput } from "./score";

export interface EstTbpResult {
  pMain: number;
  pSub: number;
  p: number;
  estRelicCount: number;
  estTbp: number;
  days: number;
  scoreToBeat: number;
  perfectionPct: number;
  /** Heuristic farming advice. */
  advice: "优先刷" | "可继续" | "可停刷" | "主属性不符";
}

function combinations<T>(items: T[], k: number): T[][] {
  if (k < 0 || k > items.length) return [];
  if (k === 0) return [[]];
  if (k === items.length) return [items.slice()];
  const result: T[][] = [];
  const walk = (start: number, path: T[]) => {
    if (path.length === k) {
      result.push(path.slice());
      return;
    }
    for (let i = start; i < items.length; i += 1) {
      path.push(items[i]!);
      walk(i + 1, path);
      path.pop();
    }
  };
  walk(0, []);
  return result;
}

function multinomialCoefficient(counts: readonly number[]): number {
  let result = 1;
  let filled = 0;
  for (const count of counts) {
    for (let i = 1; i <= count; i += 1) {
      filled += 1;
      result = (result * filled) / i;
    }
  }
  return result;
}

interface PrecomputedUpgradePattern {
  r0: number;
  r1: number;
  r2: number;
  r3: number;
  weightedProb: number;
}

function buildUpgradePatterns(upgrades: number, pLine: number): PrecomputedUpgradePattern[] {
  const denom = 4 ** upgrades;
  const patterns: PrecomputedUpgradePattern[] = [];
  for (let c0 = 0; c0 <= upgrades; c0 += 1) {
    for (let c1 = 0; c1 <= upgrades - c0; c1 += 1) {
      for (let c2 = 0; c2 <= upgrades - c0 - c1; c2 += 1) {
        const c3 = upgrades - c0 - c1 - c2;
        const prob = (pLine * multinomialCoefficient([c0, c1, c2, c3])) / denom;
        patterns.push({
          r0: (1 + c0) * 0.9,
          r1: (1 + c1) * 0.9,
          r2: (1 + c2) * 0.9,
          r3: (1 + c3) * 0.9,
          weightedProb: prob,
        });
      }
    }
  }
  return patterns;
}

// Combined 4-liner (5 upgrades) + 3-liner (4 upgrades) multiset roll tables, computed once.
const ALL_UPGRADE_PATTERNS: readonly PrecomputedUpgradePattern[] = [
  ...buildUpgradePatterns(5, P_FOUR_LINER),
  ...buildUpgradePatterns(4, P_THREE_LINER),
];

const PERM_INDICES_4: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 1, 2, 3],
  [0, 1, 3, 2],
  [0, 2, 1, 3],
  [0, 2, 3, 1],
  [0, 3, 1, 2],
  [0, 3, 2, 1],
  [1, 0, 2, 3],
  [1, 0, 3, 2],
  [1, 2, 0, 3],
  [1, 2, 3, 0],
  [1, 3, 0, 2],
  [1, 3, 2, 0],
  [2, 0, 1, 3],
  [2, 0, 3, 1],
  [2, 1, 0, 3],
  [2, 1, 3, 0],
  [2, 3, 0, 1],
  [2, 3, 1, 0],
  [3, 0, 1, 2],
  [3, 0, 2, 1],
  [3, 1, 0, 2],
  [3, 1, 2, 0],
  [3, 2, 0, 1],
  [3, 2, 1, 0],
];

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const rest = items.slice(0, i).concat(items.slice(i + 1));
    for (const perm of permutations(rest)) {
      result.push([items[i]!, ...perm]);
    }
  }
  return result;
}

export function probabilityOfInitialSubs(mainStat: string, subs: string[]): number {
  const lineWeight = (key: string) => SUBSTAT_LINE_WEIGHT[key as SubstatKey] ?? 0;
  const startRemaining = TOTAL_SUBSTAT_LINE_WEIGHT - lineWeight(mainStat);
  if (subs.length >= 4) {
    const w0 = lineWeight(subs[0]!);
    const w1 = lineWeight(subs[1]!);
    const w2 = lineWeight(subs[2]!);
    const w3 = lineWeight(subs[3]!);
    if (w0 <= 0 || w1 <= 0 || w2 <= 0 || w3 <= 0) return 0;
    const weights = [w0, w1, w2, w3];
    let total = 0;
    for (const [i0, i1, i2, i3] of PERM_INDICES_4) {
      const a = weights[i0]!;
      const b = weights[i1]!;
      const c = weights[i2]!;
      const d = weights[i3]!;
      const r0 = startRemaining;
      const r1 = r0 - a;
      const r2 = r1 - b;
      const r3 = r2 - c;
      if (r0 <= 0 || r1 <= 0 || r2 <= 0 || r3 <= 0) continue;
      total += (a / r0) * (b / r1) * (c / r2) * (d / r3);
    }
    return total;
  }
  let total = 0;
  for (const perm of permutations(subs)) {
    let remaining = startRemaining;
    let p = 1;
    for (const sub of perm) {
      const weight = lineWeight(sub);
      if (remaining <= 0 || weight <= 0) {
        p = 0;
        break;
      }
      p *= weight / remaining;
      remaining -= weight;
    }
    total += p;
  }
  return total;
}

interface CachedOpener {
  k0: SubstatKey;
  k1: SubstatKey;
  k2: SubstatKey;
  k3: SubstatKey;
  pInitial: number;
}

const openersByMainStatCache = new Map<string, readonly CachedOpener[]>();

function getOpenersForMainStat(mainStat: string): readonly CachedOpener[] {
  const cached = openersByMainStatCache.get(mainStat);
  if (cached) return cached;
  const pool = SUBSTAT_KEYS.filter((key) => key !== mainStat);
  const initialCombos = combinations([...pool], 4);
  const openers: CachedOpener[] = initialCombos.map((opener) => ({
    k0: opener[0]!,
    k1: opener[1]!,
    k2: opener[2]!,
    k3: opener[3]!,
    pInitial: probabilityOfInitialSubs(mainStat, opener),
  }));
  openersByMainStatCache.set(mainStat, openers);
  return openers;
}

interface CachedTailCdf {
  scores: Float64Array;
  tails: Float64Array;
}

const TAIL_CDF_CACHE_LIMIT = 512;
const tailCdfCache = new Map<string, CachedTailCdf>();

function buildTailCdf(mainStat: string, weights: Record<string, number>): CachedTailCdf {
  const openers = getOpenersForMainStat(mainStat);
  const weightByKey: Record<string, number> = {};
  for (const key of SUBSTAT_KEYS) {
    const w = effectiveWeight(key, weights);
    weightByKey[key] = w > 0 ? w : 0;
  }

  // Collapse openers with identical sorted weight 4-tuples (usually 495 -> 10..35 groups).
  const grouped = new Map<string, { w0: number; w1: number; w2: number; w3: number; p: number }>();
  for (const opener of openers) {
    const arr = [
      weightByKey[opener.k0] ?? 0,
      weightByKey[opener.k1] ?? 0,
      weightByKey[opener.k2] ?? 0,
      weightByKey[opener.k3] ?? 0,
    ].sort((a, b) => a - b);
    const key = `${arr[0]},${arr[1]},${arr[2]},${arr[3]}`;
    const entry = grouped.get(key);
    if (entry) entry.p += opener.pInitial;
    else
      grouped.set(key, { w0: arr[0]!, w1: arr[1]!, w2: arr[2]!, w3: arr[3]!, p: opener.pInitial });
  }

  // Accumulate probability mass per discrete score bucket (rounded to 1e-9 to avoid FP drift).
  const massByScore = new Map<number, number>();
  for (const { w0, w1, w2, w3, p } of grouped.values()) {
    if (w3 === 0) {
      massByScore.set(0, (massByScore.get(0) ?? 0) + p);
      continue;
    }
    for (const pattern of ALL_UPGRADE_PATTERNS) {
      const score = w0 * pattern.r0 + w1 * pattern.r1 + w2 * pattern.r2 + w3 * pattern.r3;
      const bucket = Math.round(score * 1e9) / 1e9;
      massByScore.set(bucket, (massByScore.get(bucket) ?? 0) + p * pattern.weightedProb);
    }
  }

  const sortedEntries = [...massByScore.entries()].sort((a, b) => a[0] - b[0]);
  const n = sortedEntries.length;
  const scores = new Float64Array(n);
  const tails = new Float64Array(n);
  let suffix = 0;
  for (let i = n - 1; i >= 0; i -= 1) {
    scores[i] = sortedEntries[i]![0];
    suffix += sortedEntries[i]![1];
    tails[i] = Math.min(1, Math.max(0, suffix));
  }
  return { scores, tails };
}

function getTailCdf(mainStat: string, weights: Record<string, number>): CachedTailCdf {
  // Plans can edit the same weights object in place. Always key by effective values.
  let cacheKey = mainStat;
  for (let i = 0; i < SUBSTAT_KEYS.length; i += 1) {
    const key = SUBSTAT_KEYS[i]!;
    if (key === mainStat) continue;
    const w = effectiveWeight(key, weights);
    if (w > 0) cacheKey += `|${i}:${w}`;
  }
  let cdf = tailCdfCache.get(cacheKey);
  if (!cdf) {
    cdf = buildTailCdf(mainStat, weights);
    if (tailCdfCache.size >= TAIL_CDF_CACHE_LIMIT) {
      const oldest = tailCdfCache.keys().next().value;
      if (oldest !== undefined) tailCdfCache.delete(oldest);
    }
    tailCdfCache.set(cacheKey, cdf);
  }
  return cdf;
}

/**
 * Probability that a random same-slot/main 5★ relic scores strictly above scoreToBeat.
 */
export function probabilitySubAboveScore(
  mainStat: string,
  weights: Record<string, number>,
  scoreToBeat: number,
): number {
  const { scores, tails } = getTailCdf(mainStat, weights);
  const threshold = scoreToBeat + 1e-9;
  let lo = 0;
  let hi = scores.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (scores[mid]! <= threshold) lo = mid + 1;
    else hi = mid;
  }
  return lo < tails.length ? tails[lo]! : 0;
}

function estimateTbpFromScore(
  relic: ScoreRelicInput,
  weights: Record<string, number>,
  scored: RelicScoreResult,
): EstTbpResult {
  const scoreToBeat = scored.weightedRolls;
  const pMain = probabilityOfMain(relic.slot, relic.mainStat);
  const pSub = probabilitySubAboveScore(relic.mainStat, weights, scoreToBeat);
  const p = pMain * pSub;
  const estRelicCount = p > 0 ? 1 / p : Number.POSITIVE_INFINITY;
  const estTbp = Number.isFinite(estRelicCount)
    ? estRelicCount * TBP_PER_RELIC
    : Number.POSITIVE_INFINITY;
  const days = Number.isFinite(estTbp) ? estTbp / TBP_PER_DAY : Number.POSITIVE_INFINITY;

  let advice: EstTbpResult["advice"] = "可继续";
  if (scored.mainStatCorrect === false) advice = "主属性不符";
  else if (days >= 60 || scored.perfectionPct >= 70) advice = "可停刷";
  else if (days <= 14) advice = "优先刷";

  return {
    pMain,
    pSub,
    p,
    estRelicCount,
    estTbp,
    days,
    scoreToBeat,
    perfectionPct: scored.perfectionPct,
    advice,
  };
}

export function estimateTbp(
  relic: ScoreRelicInput,
  weights: Record<string, number>,
  options?: { allowedMainStats?: Record<string, string[]> },
): EstTbpResult {
  const scored = scoreRelic(relic, weights, options);
  return estimateTbpFromScore(relic, weights, scored);
}

export function characterFarmInvestment(slotEstimates: Array<{ slot: string; days: number }>): {
  bottleneckSlot: string | null;
  bottleneckDays: number;
  sumDays: number;
  estimateDays: number;
} {
  if (slotEstimates.length === 0) {
    return {
      bottleneckSlot: null,
      bottleneckDays: 0,
      sumDays: 0,
      estimateDays: 0,
    };
  }
  let bottleneckSlot: string | null = null;
  let bottleneckDays = Number.NEGATIVE_INFINITY;
  let sumDays = 0;
  let anyInfinite = false;
  for (const entry of slotEstimates) {
    const days = entry.days;
    if (!Number.isFinite(days)) {
      anyInfinite = true;
      sumDays = Number.POSITIVE_INFINITY;
      bottleneckDays = Number.POSITIVE_INFINITY;
      bottleneckSlot = entry.slot;
      continue;
    }
    if (Number.isFinite(sumDays)) sumDays += days;
    if (days > bottleneckDays) {
      bottleneckDays = days;
      bottleneckSlot = entry.slot;
    }
  }
  if (anyInfinite || !Number.isFinite(bottleneckDays) || !Number.isFinite(sumDays)) {
    return {
      bottleneckSlot,
      bottleneckDays: Number.POSITIVE_INFINITY,
      sumDays: Number.POSITIVE_INFINITY,
      estimateDays: Number.POSITIVE_INFINITY,
    };
  }
  // Practical estimate: bottleneck dominates; add a soft fraction of the rest.
  const estimateDays = bottleneckDays + Math.max(0, sumDays - bottleneckDays) * 0.25;
  return { bottleneckSlot, bottleneckDays, sumDays, estimateDays };
}

export function farmingPriorityRows(
  relics: ScoreRelicInput[],
  weights: Record<string, number>,
  options?: { allowedMainStats?: Record<string, string[]> },
): Array<{
  slot: string;
  mainStat: string;
  weightedRolls: number;
  potentialPct: number;
  letterGrade: string | null;
  days: number;
  estTbp: number;
  advice: EstTbpResult["advice"];
  perfectionPct: number;
}> {
  return relics.map((relic) => {
    const score = scoreRelic(relic, weights, options);
    const tbp = estimateTbpFromScore(relic, weights, score);
    return {
      slot: relic.slot,
      mainStat: relic.mainStat,
      weightedRolls: score.weightedRolls,
      potentialPct: score.potentialPct,
      letterGrade: score.letterGrade,
      days: tbp.days,
      estTbp: tbp.estTbp,
      advice: tbp.advice,
      perfectionPct: score.perfectionPct,
    };
  });
}

export { maxWeightedRolls };
