import { totalRollsOnLine, usesEnhancementHitCount } from "@/shared/utils/relic-score";
import type { BuildTarget } from "@/types";

type StandingStat = { key: string; value: number };

export type TargetProgress = BuildTarget & {
  current: number | null;
  percent: number | null;
  gap: number | null;
};

const standingKeyByBuildKey: Record<string, string> = {
  HP: "hp",
  ATK: "attack",
  DEF: "defense",
  SPD: "speed",
  "CRIT Rate": "critRate",
  "CRIT DMG": "critDmg",
  "Effect Hit Rate": "effectHitRate",
  "Effect RES": "effectRes",
  "Break Effect": "breakEffect",
  "Outgoing Healing Boost": "healingBoost",
  "Energy Regeneration Rate": "energyRegen",
  "Physical DMG Boost": "physicalDmg",
  "Fire DMG Boost": "fireDmg",
  "Ice DMG Boost": "iceDmg",
  "Lightning DMG Boost": "lightningDmg",
  "Wind DMG Boost": "windDmg",
  "Quantum DMG Boost": "quantumDmg",
  "Imaginary DMG Boost": "imaginaryDmg",
};

const integerProgressStats = new Set(["HP", "ATK", "DEF", "SPD"]);

export function formatBuildProgressValue(statKey: string, value: number): string {
  return integerProgressStats.has(statKey) ? value.toFixed(0) : value.toFixed(1);
}

export function buildTargetProgress(
  targets: BuildTarget[],
  standingStats: StandingStat[],
): TargetProgress[] {
  const values = new Map(standingStats.map((stat) => [stat.key, stat.value]));
  return [...targets]
    .sort((left, right) => left.priority - right.priority)
    .map((target) => {
      const current = values.get(standingKeyByBuildKey[target.statKey]);
      if (current === undefined || target.target <= 0) {
        return { ...target, current: null, percent: null, gap: null };
      }
      return {
        ...target,
        current,
        percent: (current / target.target) * 100,
        gap: Math.max(0, target.target - current),
      };
    });
}

export function lowestTargetPercent(targets: Array<Pick<TargetProgress, "percent">>): number {
  if (targets.length === 0) return 0;
  return Math.min(...targets.map((target) => target.percent ?? 0));
}

/**
 * Aggregate effective substat **roll counts** on equipped relics.
 *
 * Uses total rolls (initial line + upgrades), not enhancement-hit badges.
 * Unenhanced wanted lines still count as 1 (e.g. base SPD with no +N).
 * Inventory UI continues to show enhancement hits via `enhancementHitsOnLine` (count − 1).
 */
export function effectiveSubstatCounts(
  relics: Array<{ substats?: Array<{ kind: string; key: string; count: number }> }>,
  effectiveSubstats: string[],
) {
  const selected = new Set(effectiveSubstats);
  const counts = new Map<string, number>();
  for (const relic of relics) {
    const enhancementHits = usesEnhancementHitCount(relic.substats);
    for (const stat of relic.substats ?? []) {
      if (stat.kind === "normal" && selected.has(stat.key)) {
        const rolls = totalRollsOnLine(stat, { enhancementHits });
        counts.set(stat.key, (counts.get(stat.key) ?? 0) + rolls);
      }
    }
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 0)
    .map(([key, count]) => ({ key, count }));
}

export function relicPieceCounts(relics: Array<{ setId: number }>): Map<number, number> {
  const counts = new Map<number, number>();
  for (const relic of relics) counts.set(relic.setId, (counts.get(relic.setId) ?? 0) + 1);
  return counts;
}
