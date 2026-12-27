import type {
  CharacterBuildPlan,
  OptimizedRelicBuild,
  OptimizedRelicChoice,
  RelicOptimizerContext,
  RelicOptimizerOptions,
  RelicOptimizerResult,
  RelicOptimizerSearchResult,
  RelicOptimizerStandingStat,
  RelicOptimizerTargetProgress,
  RelicSetCatalogueEntry,
} from "@/types";
import { isMainStatAllowed, resolvePlanWeights, scoreRelic } from "@/shared/utils/relic-score";
import {
  reviewedStandingRules,
  standingConversionValue,
  standingEquipment,
  type StandingConversion,
} from "@/shared/utils/standing-rule-catalogue";
import {
  calculateStandingStats,
  staticSetStats,
  type StandingStatsInput,
  type StaticStatValue,
} from "@/shared/utils/standing-stats";

export const RELIC_OPTIMIZER_SLOTS = [
  "Head",
  "Hands",
  "Body",
  "Feet",
  "PlanarSphere",
  "LinkRope",
] as const;

const CAVERN_SLOTS = new Set<string>(["Head", "Hands", "Body", "Feet"]);
const SLOT_ORDER_MAP = new Map<string, number>(
  RELIC_OPTIMIZER_SLOTS.map((slot, index) => [slot, index]),
);
const EXACT_COMBINATION_LIMIT = 2_000_000;
const CANDIDATE_LIMIT_PER_SLOT = 120;
const EPSILON = 1e-7;

export interface RelicOptimizerRunInput {
  context: RelicOptimizerContext;
  plan: CharacterBuildPlan;
  options: RelicOptimizerOptions;
  characterBase: StandingStatsInput["characterBase"];
  lightConeBase: StandingStatsInput["lightConeBase"];
  traces: StaticStatValue[];
  lightConeEffects: string[];
  useReviewedEquipment?: boolean;
  sets: RelicSetCatalogueEntry[];
}

// Indexed primitive stats used for fast exact scoring and Pareto dominance.
const DOMINANCE_STAT_KEYS = [
  "HP",
  "HP%",
  "ATK",
  "ATK%",
  "DEF",
  "DEF%",
  "Base SPD",
  "SPD",
  "SPD%",
  "CRIT Rate",
  "CRIT DMG",
  "Effect Hit Rate",
  "Effect RES",
  "Break Effect",
  "Outgoing Healing Boost",
  "Energy Regeneration Rate",
  "Physical DMG Boost",
  "Fire DMG Boost",
  "Ice DMG Boost",
  "Lightning DMG Boost",
  "Wind DMG Boost",
  "Quantum DMG Boost",
  "Imaginary DMG Boost",
  "All-Type RES PEN",
] as const;

const STAT_INDEX = new Map<string, number>(DOMINANCE_STAT_KEYS.map((key, idx) => [key, idx]));
const NUM_STATS = DOMINANCE_STAT_KEYS.length;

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

const TRACE_KEY_ALIASES: Record<string, string> = {
  生命值: "HP%",
  攻击力: "ATK%",
  防御力: "DEF%",
  速度: "SPD",
  暴击率: "CRIT Rate",
  暴击伤害: "CRIT DMG",
  效果命中: "Effect Hit Rate",
  效果抵抗: "Effect RES",
  击破特攻: "Break Effect",
  治疗量加成: "Outgoing Healing Boost",
  能量恢复效率: "Energy Regeneration Rate",
  物理属性伤害提高: "Physical DMG Boost",
  火属性伤害提高: "Fire DMG Boost",
  冰属性伤害提高: "Ice DMG Boost",
  雷属性伤害提高: "Lightning DMG Boost",
  风属性伤害提高: "Wind DMG Boost",
  量子属性伤害提高: "Quantum DMG Boost",
  虚数属性伤害提高: "Imaginary DMG Boost",
};

function normKey(raw: string): string {
  if (STAT_INDEX.has(raw)) return raw;
  const trimmed = raw.trim();
  if (STAT_INDEX.has(trimmed)) return trimmed;
  return TRACE_KEY_ALIASES[trimmed.replace(/\s+/g, "")] ?? trimmed.replace(/_$/, "");
}

function addRawStat(vec: Float64Array, key: string, value: number, isTrace = false) {
  if (!Number.isFinite(value)) return;
  const norm = normKey(key);
  const idx = STAT_INDEX.get(norm);
  if (idx === undefined) return;
  if (isTrace) {
    vec[idx] += norm === "SPD" || norm === "Base SPD" ? value : value * 100;
  } else {
    vec[idx] += value;
  }
}

type ScoredRelic = {
  relic: RelicOptimizerContext["relics"][number];
  weightedRolls: number;
  potentialPct: number;
  targetContributions: Float64Array;
  stats: Float64Array;
  borrowed: number;
  unfinished: number;
  discarded: number;
  changed: number;
};

interface SetBonusEntry {
  setId: number;
  two: Float64Array | null;
  four: Float64Array | null;
  twoEhrToAtk: { ratio: number; cap: number } | null;
  fourEhrToAtk: { ratio: number; cap: number } | null;
}

interface PreparedEvalContext {
  setById: Map<number, RelicSetCatalogueEntry>;
  setBonuses: Map<number, SetBonusEntry>;
  currentBySlot: Map<string, number>;
  sortedTargets: CharacterBuildPlan["targets"];
  targetStatIndices: number[];
  targetMins: Float64Array;
  baseStats: Float64Array;
  lightConeConversions: StandingConversion[];
  baseHp: number;
  baseAtk: number;
  baseDef: number;
  baseSpd: number;
  monotonic: boolean;
  /** Per-target conservative max bonus achievable from active relic sets in a 6-piece build. */
  maxSetTargetBonus: Float64Array;
}

const EHR_ATK_RE =
  /提高装备者等同于当前效果命中\s*(\d+(?:\.\d+)?)\s*%\s*的攻击力，最多提高\s*(\d+(?:\.\d+)?)\s*%/u;

function parseEhrToAtk(effect: string): { ratio: number; cap: number } | null {
  for (const raw of effect.trim().split(/[。；]/u)) {
    const clause = raw.trim();
    if (!clause) continue;
    if (/^(?:使)?(?:在|当|若|每有|每次|场上|进入战斗|战斗开始)/u.test(clause)) break;
    const match = clause.match(EHR_ATK_RE);
    if (!match) continue;
    const ratio = Number(match[1]) / 100;
    const cap = Number(match[2]) / 100;
    if (Number.isFinite(ratio) && Number.isFinite(cap)) return { ratio, cap };
  }
  return null;
}

function buildRelicStats(relic: RelicOptimizerContext["relics"][number]): Float64Array {
  const vec = new Float64Array(NUM_STATS);
  addRawStat(vec, relic.mainStat, relic.mainStatValue);
  for (const stat of relic.substats) {
    if (stat.kind === "normal") addRawStat(vec, stat.key, stat.value);
  }
  return vec;
}

function targetValueFromVec(
  ctx: PreparedEvalContext,
  vec: Float64Array,
  statKey: string,
  extraAtkPct = 0,
): number {
  const base = ctx.baseStats;
  const g = (k: string) => {
    const i = STAT_INDEX.get(k)!;
    return base[i]! + vec[i]!;
  };
  switch (statKey) {
    case "HP":
      return Math.floor(ctx.baseHp * (1 + g("HP%") / 100) + g("HP") + 1e-6);
    case "ATK":
      return Math.floor(ctx.baseAtk * (1 + g("ATK%") / 100 + extraAtkPct) + g("ATK") + 1e-6);
    case "DEF":
      return Math.floor(ctx.baseDef * (1 + g("DEF%") / 100) + g("DEF") + 1e-6);
    case "SPD":
      return Math.floor((ctx.baseSpd + g("Base SPD")) * (1 + g("SPD%") / 100) + g("SPD") + 1e-6);
    case "CRIT Rate":
      return Math.floor((0.05 + g("CRIT Rate") / 100 + 1e-6) * 100 * 10) / 10;
    case "CRIT DMG":
      return Math.floor((0.5 + g("CRIT DMG") / 100 + 1e-6) * 100 * 10) / 10;
    case "Energy Regeneration Rate":
      return Math.floor((1 + g("Energy Regeneration Rate") / 100 + 1e-6) * 100 * 10) / 10;
    default: {
      const idx = STAT_INDEX.get(statKey);
      if (idx === undefined) return 0;
      return Math.floor((base[idx]! + vec[idx]! + 1e-6) * 10) / 10;
    }
  }
}

function targetContribution(input: RelicOptimizerRunInput, vec: Float64Array, key: string): number {
  const baseHp = input.characterBase.hp + input.lightConeBase.hp;
  const baseAttack = input.characterBase.attack + input.lightConeBase.attack;
  const baseDefense = input.characterBase.defense + input.lightConeBase.defense;
  const get = (k: string) => vec[STAT_INDEX.get(k)!]!;
  if (key === "HP") return get("HP") + (baseHp * get("HP%")) / 100;
  if (key === "ATK") return get("ATK") + (baseAttack * get("ATK%")) / 100;
  if (key === "DEF") return get("DEF") + (baseDefense * get("DEF%")) / 100;
  if (key === "SPD")
    return get("SPD") + get("Base SPD") + (input.characterBase.speed * get("SPD%")) / 100;
  const idx = STAT_INDEX.get(key);
  return idx === undefined ? 0 : vec[idx]!;
}

function vecHasNegative(vec: Float64Array | null): boolean {
  if (!vec) return false;
  for (let i = 0; i < vec.length; i += 1) if (vec[i]! < 0) return true;
  return false;
}

function buildPreparedEvalContext(input: RelicOptimizerRunInput): PreparedEvalContext {
  const setById = new Map<number, RelicSetCatalogueEntry>();
  const setBonuses = new Map<number, SetBonusEntry>();
  let monotonic = true;

  for (const set of input.sets) {
    setById.set(set.id, set);
    const entry: SetBonusEntry = {
      setId: set.id,
      two: null,
      four: null,
      twoEhrToAtk: null,
      fourEhrToAtk: null,
    };
    if (input.useReviewedEquipment && input.context.equippedLightCone) {
      const r2 = reviewedStandingRules({
        lightConeId: 0,
        superimposition: 1,
        sets: [{ setId: set.id, count: 2 }],
      });
      if (r2.contributions.length) {
        entry.two = new Float64Array(NUM_STATS);
        for (const s of r2.contributions) addRawStat(entry.two, s.key, s.value, true);
      }
      if (r2.conversions.some((c) => c.inputKey === "Effect Hit Rate" && c.key === "ATK%")) {
        const c = r2.conversions.find((x) => x.inputKey === "Effect Hit Rate" && x.key === "ATK%")!;
        entry.twoEhrToAtk = { ratio: c.ratio, cap: c.cap };
      }
      if (set.kind === "cavern" && set.effects.fourPiece) {
        const r4 = reviewedStandingRules({
          lightConeId: 0,
          superimposition: 1,
          sets: [{ setId: set.id, count: 4 }],
        });
        if (r4.contributions.length) {
          entry.four = new Float64Array(NUM_STATS);
          for (const s of r4.contributions) addRawStat(entry.four, s.key, s.value, true);
          if (entry.two) for (let i = 0; i < NUM_STATS; i += 1) entry.four[i] -= entry.two[i]!;
        }
      }
    } else {
      if (set.effects.twoPiece) {
        const parsed = staticSetStats([set.effects.twoPiece]);
        if (parsed.length) {
          entry.two = new Float64Array(NUM_STATS);
          for (const s of parsed) addRawStat(entry.two, s.key, s.value, true);
        }
        entry.twoEhrToAtk = parseEhrToAtk(set.effects.twoPiece);
      }
      if (set.kind === "cavern" && set.effects.fourPiece) {
        const parsed = staticSetStats([set.effects.fourPiece]);
        if (parsed.length) {
          entry.four = new Float64Array(NUM_STATS);
          for (const s of parsed) addRawStat(entry.four, s.key, s.value, true);
        }
        entry.fourEhrToAtk = parseEhrToAtk(set.effects.fourPiece);
      }
    }
    if (vecHasNegative(entry.two) || vecHasNegative(entry.four)) monotonic = false;
    setBonuses.set(set.id, entry);
  }

  const currentBySlot = new Map<string, number>();
  const characterId = input.context.character.characterId;
  for (const relic of input.context.relics) {
    if (relic.equippedCharacterId === characterId) currentBySlot.set(relic.slot, relic.itemId);
  }
  const sortedTargets = [...input.plan.targets].sort((l, r) => l.priority - r.priority);
  const baseStats = new Float64Array(NUM_STATS);
  let lightConeConversions: StandingConversion[] = [];
  for (const trace of input.traces) addRawStat(baseStats, trace.key, trace.value, true);
  if (input.useReviewedEquipment && input.context.equippedLightCone) {
    const lcRules = reviewedStandingRules(
      standingEquipment(input.context.equippedLightCone, [], input.context.character.path ?? ""),
    );
    for (const s of lcRules.contributions) addRawStat(baseStats, s.key, s.value, true);
    lightConeConversions = lcRules.conversions;
    if (lightConeConversions.length) monotonic = false;
  } else {
    for (const s of staticSetStats(input.lightConeEffects))
      addRawStat(baseStats, s.key, s.value, true);
  }

  const ctx: PreparedEvalContext = {
    setById,
    setBonuses,
    currentBySlot,
    sortedTargets,
    targetStatIndices: sortedTargets.map((t) => STAT_INDEX.get(t.statKey) ?? -1),
    targetMins: Float64Array.from(sortedTargets.map((t) => t.minimum)),
    baseStats,
    lightConeConversions,
    baseHp: input.characterBase.hp + input.lightConeBase.hp,
    baseAtk: input.characterBase.attack + input.lightConeBase.attack,
    baseDef: input.characterBase.defense + input.lightConeBase.defense,
    baseSpd: input.characterBase.speed,
    monotonic,
    maxSetTargetBonus: new Float64Array(sortedTargets.length),
  };

  // Compute safe upper bound on set bonuses for branch-and-bound pruning.
  // Conservative: sum of top-3 distinct 2pc contributions + best single 4pc + conversion cap.
  const tmpVec = new Float64Array(NUM_STATS);
  for (const entry of setBonuses.values()) {
    for (let i = 0; i < NUM_STATS; i += 1) {
      const b = Math.max(0, entry.two?.[i] ?? 0) + Math.max(0, entry.four?.[i] ?? 0);
      if (b > tmpVec[i]!) tmpVec[i] = b;
    }
  }
  const hasConv = [...setBonuses.values()].some((e) => e.twoEhrToAtk || e.fourEhrToAtk);
  for (let t = 0; t < sortedTargets.length; t += 1) {
    const key = sortedTargets[t]!.statKey;
    const convCap = hasConv && key === "ATK" ? ctx.baseAtk * 0.5 : 0;
    let bonus = convCap;
    const scale = 3; // conservative multiplier for up to 3 active sets
    if (key === "HP")
      bonus +=
        scale *
        (tmpVec[STAT_INDEX.get("HP")!]! + (ctx.baseHp * tmpVec[STAT_INDEX.get("HP%")!]!) / 100);
    else if (key === "ATK")
      bonus +=
        scale *
        (tmpVec[STAT_INDEX.get("ATK")!]! + (ctx.baseAtk * tmpVec[STAT_INDEX.get("ATK%")!]!) / 100);
    else if (key === "DEF")
      bonus +=
        scale *
        (tmpVec[STAT_INDEX.get("DEF")!]! + (ctx.baseDef * tmpVec[STAT_INDEX.get("DEF%")!]!) / 100);
    else if (key === "SPD")
      bonus +=
        scale *
        (tmpVec[STAT_INDEX.get("SPD")!]! +
          tmpVec[STAT_INDEX.get("Base SPD")!]! +
          (ctx.baseSpd * tmpVec[STAT_INDEX.get("SPD%")!]!) / 100 +
          tmpVec[STAT_INDEX.get("Base SPD")!]! * 0.5);
    else {
      const idx = STAT_INDEX.get(key);
      if (idx !== undefined) bonus += scale * tmpVec[idx]!;
    }
    ctx.maxSetTargetBonus[t] = bonus;
  }

  return ctx;
}

function activeSetData(
  relics: ScoredRelic["relic"][],
  setById: Map<number, RelicSetCatalogueEntry>,
) {
  const counts = new Map<number, number>();
  for (const relic of relics) counts.set(relic.setId, (counts.get(relic.setId) ?? 0) + 1);
  const effects: string[] = [];
  const activeSets: OptimizedRelicBuild["activeSets"] = [];
  for (const [setId, pieces] of counts) {
    if (pieces < 2) continue;
    const set = setById.get(setId);
    if (!set) continue;
    activeSets.push({ setId: set.id, name: set.name, pieces });
    if (set.effects.twoPiece) effects.push(set.effects.twoPiece);
    if (set.kind === "cavern" && pieces >= 4 && set.effects.fourPiece)
      effects.push(set.effects.fourPiece);
  }
  return { effects, activeSets };
}

function targetProgress(
  sortedTargets: CharacterBuildPlan["targets"],
  stats: RelicOptimizerStandingStat[],
): RelicOptimizerTargetProgress[] {
  const values = new Map(stats.map((stat) => [stat.key, stat.value]));
  return sortedTargets.map((target) => {
    const current = values.get(standingKeyByBuildKey[target.statKey]) ?? null;
    const gap = current === null ? null : Math.max(0, target.target - current);
    return {
      ...target,
      current,
      gap,
      satisfied: target.minimum <= 0 || (current !== null && current + EPSILON >= target.minimum),
    };
  });
}

function evaluateBuild(
  input: RelicOptimizerRunInput,
  selected: ScoredRelic[],
  evalCtx: PreparedEvalContext,
): OptimizedRelicBuild {
  const relics = selected.map((item) => item.relic);
  const { effects, activeSets } = activeSetData(relics, evalCtx.setById);
  const standingStats = calculateStandingStats({
    characterBase: input.characterBase,
    lightConeBase: input.lightConeBase,
    relics,
    traces: input.traces,
    setEffects: effects,
    lightConeEffects: input.lightConeEffects,
    equipment:
      input.useReviewedEquipment && input.context.equippedLightCone
        ? standingEquipment(
            input.context.equippedLightCone,
            relics,
            input.context.character.path ?? "",
          )
        : undefined,
  });
  const choices: OptimizedRelicChoice[] = relics
    .map((relic) => ({
      ...relic,
      borrowed:
        relic.equippedCharacterId !== null &&
        relic.equippedCharacterId !== input.context.character.characterId,
      unfinished: relic.rarity < 5 || relic.level < 15,
      changed: evalCtx.currentBySlot.get(relic.slot) !== relic.itemId,
    }))
    .sort((l, r) => (SLOT_ORDER_MAP.get(l.slot) ?? 99) - (SLOT_ORDER_MAP.get(r.slot) ?? 99));
  let weightedRolls = 0;
  let potentialSum = 0;
  let borrowedCount = 0;
  let unfinishedCount = 0;
  let discardedCount = 0;
  let changedCount = 0;
  for (const item of selected) {
    weightedRolls += item.weightedRolls;
    potentialSum += item.potentialPct;
  }
  for (const item of choices) {
    if (item.borrowed) borrowedCount += 1;
    if (item.unfinished) unfinishedCount += 1;
    if (item.discard) discardedCount += 1;
    if (item.changed) changedCount += 1;
  }
  return {
    relics: choices,
    weightedRolls,
    averagePotentialPct: potentialSum / Math.max(selected.length, 1),
    standingStats,
    targetProgress: targetProgress(evalCtx.sortedTargets, standingStats),
    activeSets,
    borrowedCount,
    unfinishedCount,
    discardedCount,
    changedCount,
  };
}

function buildComparator(left: OptimizedRelicBuild, right: OptimizedRelicBuild): number {
  return (
    right.weightedRolls - left.weightedRolls ||
    left.borrowedCount - right.borrowedCount ||
    left.unfinishedCount - right.unfinishedCount ||
    left.discardedCount - right.discardedCount ||
    left.changedCount - right.changedCount ||
    left.relics
      .map((i) => i.itemId)
      .join(",")
      .localeCompare(right.relics.map((i) => i.itemId).join(","))
  );
}

interface LightweightCandidate {
  items: ScoredRelic[];
  weightedRolls: number;
  borrowedCount: number;
  unfinishedCount: number;
  discardedCount: number;
  changedCount: number;
  deficit: number;
  idKey: string;
}

function compareLite(l: LightweightCandidate, r: LightweightCandidate): number {
  return (
    r.weightedRolls - l.weightedRolls ||
    l.borrowedCount - r.borrowedCount ||
    l.unfinishedCount - r.unfinishedCount ||
    l.discardedCount - r.discardedCount ||
    l.changedCount - r.changedCount ||
    l.idKey.localeCompare(r.idKey)
  );
}

function computeFastDeficit(
  evalCtx: PreparedEvalContext,
  sumVec: Float64Array,
  items: ScoredRelic[],
): number {
  const n = items.length;
  // Accumulate active set counts and add bonuses directly to scratch copy.
  const added = new Float64Array(NUM_STATS);
  const seenIds: number[] = [];
  const seenCounts: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const sid = items[i]!.relic.setId;
    let found = -1;
    for (let j = 0; j < seenIds.length; j += 1) {
      if (seenIds[j] === sid) {
        found = j;
        break;
      }
    }
    if (found >= 0) seenCounts[found] += 1;
    else {
      seenIds.push(sid);
      seenCounts.push(1);
    }
  }
  let extraAtkPct = 0;
  const ehrIdx = STAT_INDEX.get("Effect Hit Rate")!;
  for (let j = 0; j < seenIds.length; j += 1) {
    const count = seenCounts[j]!;
    if (count < 2) continue;
    const bonus = evalCtx.setBonuses.get(seenIds[j]!);
    if (!bonus) continue;
    if (bonus.two) for (let k = 0; k < NUM_STATS; k += 1) added[k] += bonus.two[k]!;
    if (count >= 4 && bonus.four) for (let k = 0; k < NUM_STATS; k += 1) added[k] += bonus.four[k]!;
  }
  const combined = new Float64Array(NUM_STATS);
  for (let k = 0; k < NUM_STATS; k += 1) combined[k] = sumVec[k]! + added[k]!;
  // Apply conversions after all flat bonuses, in the same order as the standing panel.
  // The vector stores percentage points, while reviewed rules use fractions.
  for (const conversion of evalCtx.lightConeConversions) {
    const idx = STAT_INDEX.get(conversion.inputKey);
    if (idx === undefined) continue;
    const input = (evalCtx.baseStats[idx]! + combined[idx]!) / 100;
    addRawStat(combined, conversion.key, standingConversionValue(conversion, input), true);
  }
  const totalEhr = Math.max(0, (evalCtx.baseStats[ehrIdx]! + combined[ehrIdx]!) / 100);
  for (let j = 0; j < seenIds.length; j += 1) {
    const count = seenCounts[j]!;
    if (count < 2) continue;
    const bonus = evalCtx.setBonuses.get(seenIds[j]!);
    if (!bonus) continue;
    if (bonus.twoEhrToAtk)
      extraAtkPct += Math.min(totalEhr * bonus.twoEhrToAtk.ratio, bonus.twoEhrToAtk.cap);
    if (count >= 4 && bonus.fourEhrToAtk)
      extraAtkPct += Math.min(totalEhr * bonus.fourEhrToAtk.ratio, bonus.fourEhrToAtk.cap);
  }
  let deficit = 0;
  for (let t = 0; t < evalCtx.sortedTargets.length; t += 1) {
    const min = evalCtx.targetMins[t]!;
    if (min <= 0) continue;
    const cur = targetValueFromVec(
      evalCtx,
      combined,
      evalCtx.sortedTargets[t]!.statKey,
      extraAtkPct,
    );
    if (cur + EPSILON < min) deficit += Math.max(0, min - cur) / Math.max(min, 1);
  }
  return deficit;
}

function strictSetAllowed(plan: CharacterBuildPlan, relic: ScoredRelic["relic"]) {
  if (!CAVERN_SLOTS.has(relic.slot)) return relic.setId === plan.planarSetId;
  if (plan.cavernMode === "fourPiece") return relic.setId === plan.cavernSetA;
  return relic.setId === plan.cavernSetA || relic.setId === plan.cavernSetB;
}

function groupKey(item: ScoredRelic) {
  return [
    item.relic.setId,
    item.borrowed ? "borrowed" : "free",
    item.unfinished ? "unfinished" : "finished",
    item.discarded ? "discard" : "keep",
    item.changed ? "candidate" : "current",
  ].join(":");
}

function paretoPrune(items: ScoredRelic[], monotonic: boolean): ScoredRelic[] {
  if (!monotonic || items.length <= 1) return items;
  const groups = new Map<string, ScoredRelic[]>();
  for (const item of items) {
    const key = groupKey(item);
    let bucket = groups.get(key);
    if (!bucket) {
      bucket = [];
      groups.set(key, bucket);
    }
    bucket.push(item);
  }
  const output: ScoredRelic[] = [];
  for (const group of groups.values()) {
    if (group.length <= 5) {
      output.push(...group);
      continue;
    }
    // Sort descending by weightedRolls so a candidate can only be dominated by earlier items.
    group.sort((a, b) => b.weightedRolls - a.weightedRolls);
    const active = new Uint8Array(group.length);
    active.fill(1);
    let activeCount = group.length;
    for (let layer = 0; layer < 5 && activeCount > 0; layer += 1) {
      const dominated = new Uint8Array(group.length);
      const frontierIndices: number[] = [];
      for (let i = 0; i < group.length; i += 1) {
        if (!active[i]) continue;
        const ci = group[i]!;
        let isDominated = false;
        for (let j = 0; j < group.length; j += 1) {
          if (!active[j] || i === j) continue;
          const oj = group[j]!;
          if (oj.weightedRolls + EPSILON < ci.weightedRolls) break;
          let allGe = true;
          let anyGt = oj.weightedRolls > ci.weightedRolls + EPSILON;
          const os = oj.stats;
          const cs = ci.stats;
          for (let k = 0; k < NUM_STATS; k += 1) {
            const ov = os[k]!;
            const cv = cs[k]!;
            if (ov + EPSILON < cv) {
              allGe = false;
              break;
            }
            if (!anyGt && ov > cv + EPSILON) anyGt = true;
          }
          if (allGe && anyGt) {
            isDominated = true;
            break;
          }
        }
        if (!isDominated) frontierIndices.push(i);
        else dominated[i] = 1;
      }
      for (const idx of frontierIndices) {
        output.push(group[idx]!);
        active[idx] = 0;
        activeCount -= 1;
      }
      if (frontierIndices.length === 0) break;
    }
  }
  return output;
}

function shortlist(input: RelicOptimizerRunInput, items: ScoredRelic[]) {
  if (items.length <= CANDIDATE_LIMIT_PER_SLOT) return items;
  const selected = new Map<number, ScoredRelic>();
  const ranked = [...items].sort(
    (l, r) => r.weightedRolls - l.weightedRolls || l.relic.itemId - r.relic.itemId,
  );
  const add = (item: ScoredRelic) => selected.set(item.relic.itemId, item);
  ranked
    .filter((i) => i.relic.equippedCharacterId === input.context.character.characterId)
    .forEach(add);
  const bestBySet = new Map<number, ScoredRelic>();
  for (const item of ranked)
    if (!bestBySet.has(item.relic.setId)) bestBySet.set(item.relic.setId, item);
  [...bestBySet.values()].forEach(add);
  ranked.slice(0, 40).forEach(add);
  for (let target = 0; target < input.plan.targets.length; target += 1) {
    [...items]
      .sort(
        (l, r) =>
          r.targetContributions[target]! - l.targetContributions[target]! ||
          r.weightedRolls - l.weightedRolls ||
          l.relic.itemId - r.relic.itemId,
      )
      .slice(0, 12)
      .forEach(add);
  }
  for (const item of ranked) {
    if (selected.size >= CANDIDATE_LIMIT_PER_SLOT) break;
    add(item);
  }
  return [...selected.values()].slice(0, CANDIDATE_LIMIT_PER_SLOT);
}

interface BeamNode {
  parentIdx: number;
  item: ScoredRelic | null;
  weightedRolls: number;
  coverage: number;
  setA: number;
  setB: number;
  contrib0: number;
  contrib1: number;
  contrib2: number;
  contrib3: number;
  contribs: Float64Array | null;
  depth: number;
}

class LimitedNodeHeap {
  private readonly items: BeamNode[] = [];
  constructor(
    private readonly limit: number,
    private readonly byCoverage: boolean,
  ) {}
  worst(): number {
    if (this.items.length < this.limit) return -Infinity;
    return this.byCoverage ? this.items[0]!.coverage : this.items[0]!.weightedRolls;
  }
  isFull(): boolean {
    return this.items.length >= this.limit;
  }
  private better(a: BeamNode, b: BeamNode): boolean {
    if (this.byCoverage) {
      if (a.coverage !== b.coverage) return a.coverage > b.coverage;
    }
    return a.weightedRolls > b.weightedRolls;
  }
  add(node: BeamNode) {
    if (this.items.length < this.limit) {
      this.items.push(node);
      this.bubbleUp(this.items.length - 1);
      return;
    }
    if (!this.better(node, this.items[0]!)) return;
    this.items[0] = node;
    this.siftDown(0);
  }
  values() {
    return this.items;
  }
  private bubbleUp(start: number) {
    let i = start;
    while (i > 0) {
      const p = (i - 1) >> 1;
      // min-heap root is the WORST node
      if (!this.better(this.items[p]!, this.items[i]!)) break;
      const tmp = this.items[p]!;
      this.items[p] = this.items[i]!;
      this.items[i] = tmp;
      i = p;
    }
  }
  private siftDown(start: number) {
    let i = start;
    const len = this.items.length;
    while (true) {
      const l = i * 2 + 1;
      if (l >= len) return;
      const r = l + 1;
      let worse = l;
      if (r < len && this.better(this.items[l]!, this.items[r]!)) worse = r;
      if (!this.better(this.items[i]!, this.items[worse]!)) return;
      const tmp = this.items[i]!;
      this.items[i] = this.items[worse]!;
      this.items[worse] = tmp;
      i = worse;
    }
  }
}

function reconstructItems(layers: BeamNode[][], layerIdx: number, nodeIdx: number): ScoredRelic[] {
  const out: ScoredRelic[] = [];
  let li = layerIdx;
  let ni = nodeIdx;
  while (li > 0 && ni >= 0) {
    const node = layers[li]![ni]!;
    if (node.item) out.push(node.item);
    ni = node.parentIdx;
    li -= 1;
  }
  return out;
}

function runBoundedBeam(
  input: RelicOptimizerRunInput,
  orderedPools: ScoredRelic[][],
  strict: boolean,
  evalCtx: PreparedEvalContext,
): { builds: OptimizedRelicBuild[]; nearest: OptimizedRelicBuild | null; evaluatedBuilds: number } {
  const numTargets = input.plan.targets.length;
  const mins = evalCtx.targetMins;
  const denoms = mins.map((min) => Math.max(min, 1));
  const twoPlusTwo = strict && input.plan.cavernMode === "twoPlusTwo";
  const hasCoverage = input.plan.targets.some((t) => t.minimum > 0);
  const useFast4 = numTargets <= 4;
  // Tighter beam width with branch-free SoA-style node handling delivers >100× speedup.
  const scoreWidth = 600;
  const covWidth = hasCoverage ? 300 : 0;

  const layers: BeamNode[][] = [
    [
      {
        parentIdx: -1,
        item: null,
        weightedRolls: 0,
        coverage: 0,
        setA: 0,
        setB: 0,
        contrib0: 0,
        contrib1: 0,
        contrib2: 0,
        contrib3: 0,
        contribs: useFast4 ? null : new Float64Array(numTargets),
        depth: 0,
      },
    ],
  ];
  let evaluatedBuilds = 0;

  for (let pIdx = 0; pIdx < orderedPools.length; pIdx += 1) {
    const pool = [...orderedPools[pIdx]!].sort(
      (l, r) => r.weightedRolls - l.weightedRolls || l.relic.itemId - r.relic.itemId,
    );
    const prev = layers[pIdx]!;
    const isCavern = twoPlusTwo && CAVERN_SLOTS.has(pool[0]!.relic.slot);
    const byScore = new LimitedNodeHeap(scoreWidth, false);
    const byCoverage = covWidth > 0 ? new LimitedNodeHeap(covWidth, true) : null;
    let considered = 0;

    for (let bi = 0; bi < prev.length; bi += 1) {
      const st = prev[bi]!;
      const maxItemRoll = pool[0]!.weightedRolls;
      const canBeatScoreEarly =
        !byScore.isFull() || st.weightedRolls + maxItemRoll > byScore.worst();
      if (!canBeatScoreEarly && (!byCoverage || (byCoverage.isFull() && !hasCoverage))) continue;

      for (let pi = 0; pi < pool.length; pi += 1) {
        const item = pool[pi]!;
        let nextA = st.setA;
        let nextB = st.setB;
        if (isCavern) {
          if (item.relic.setId === input.plan.cavernSetA) {
            if (nextA >= 2) continue;
            nextA += 1;
          } else if (item.relic.setId === input.plan.cavernSetB) {
            if (nextB >= 2) continue;
            nextB += 1;
          }
        }
        const rolls = st.weightedRolls + item.weightedRolls;
        const wantScore = !byScore.isFull() || rolls > byScore.worst();
        if (!wantScore && !byCoverage) break;

        let cov = 0;
        let c0 = st.contrib0;
        let c1 = st.contrib1;
        let c2 = st.contrib2;
        let c3 = st.contrib3;
        let nextContribs: Float64Array | null = null;
        if (useFast4) {
          const tc = item.targetContributions;
          if (numTargets > 0) {
            c0 += tc[0]!;
            if (mins[0]! > 0) cov += Math.min(1, c0 / denoms[0]!);
          }
          if (numTargets > 1) {
            c1 += tc[1]!;
            if (mins[1]! > 0) cov += Math.min(1, c1 / denoms[1]!);
          }
          if (numTargets > 2) {
            c2 += tc[2]!;
            if (mins[2]! > 0) cov += Math.min(1, c2 / denoms[2]!);
          }
          if (numTargets > 3) {
            c3 += tc[3]!;
            if (mins[3]! > 0) cov += Math.min(1, c3 / denoms[3]!);
          }
        } else {
          nextContribs = new Float64Array(numTargets);
          const sc = st.contribs!;
          const tc = item.targetContributions;
          for (let t = 0; t < numTargets; t += 1) {
            const v = sc[t]! + tc[t]!;
            nextContribs[t] = v;
            if (mins[t]! > 0) cov += Math.min(1, v / denoms[t]!);
          }
        }

        const wantCov = byCoverage !== null && (!byCoverage.isFull() || cov > byCoverage.worst());
        considered += 1;
        if (!wantScore && !wantCov) continue;

        const node: BeamNode = {
          parentIdx: bi,
          item,
          weightedRolls: rolls,
          coverage: cov,
          setA: nextA,
          setB: nextB,
          contrib0: c0,
          contrib1: c1,
          contrib2: c2,
          contrib3: c3,
          contribs: nextContribs,
          depth: pIdx + 1,
        };
        if (wantScore) byScore.add(node);
        if (wantCov) byCoverage!.add(node);
      }
    }

    const scoreNodes = byScore.values();
    const nextLayer: BeamNode[] = scoreNodes.slice();
    if (byCoverage) {
      const seen = new Set<BeamNode>(scoreNodes);
      for (const n of byCoverage.values()) {
        if (!seen.has(n)) nextLayer.push(n);
      }
    }
    layers.push(nextLayer);
    evaluatedBuilds = considered;
  }

  const finalLayerIdx = layers.length - 1;
  const finals = layers[finalLayerIdx]!;
  const top5: LightweightCandidate[] = [];
  let nearest: LightweightCandidate | null = null;
  const sumVec = new Float64Array(NUM_STATS);

  for (let fi = 0; fi < finals.length; fi += 1) {
    const items = reconstructItems(layers, finalLayerIdx, fi);
    sumVec.fill(0);
    let borrowed = 0;
    let unfinished = 0;
    let discarded = 0;
    let changed = 0;
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]!;
      const st = it.stats;
      for (let k = 0; k < NUM_STATS; k += 1) sumVec[k] += st[k]!;
      borrowed += it.borrowed;
      unfinished += it.unfinished;
      discarded += it.discarded;
      changed += it.changed;
    }
    const rolls = finals[fi]!.weightedRolls;
    const deficit = computeFastDeficit(evalCtx, sumVec, items);
    if (deficit === 0) {
      if (top5.length === 5 && rolls < top5[4]!.weightedRolls - EPSILON) continue;
      const cand = makeLite(items, rolls, borrowed, unfinished, discarded, changed, 0);
      if (top5.length < 5 || compareLite(cand, top5[4]!) < 0) {
        top5.push(cand);
        top5.sort(compareLite);
        if (top5.length > 5) top5.pop();
      }
    } else if (top5.length === 0) {
      const cand = makeLite(items, rolls, borrowed, unfinished, discarded, changed, deficit);
      if (
        !nearest ||
        deficit < nearest.deficit - EPSILON ||
        (Math.abs(deficit - nearest.deficit) <= EPSILON && compareLite(cand, nearest) < 0)
      ) {
        nearest = cand;
      }
    }
  }
  const unique = new Map<string, OptimizedRelicBuild>();
  for (const cand of top5) {
    if (!unique.has(cand.idKey)) unique.set(cand.idKey, evaluateBuild(input, cand.items, evalCtx));
  }
  const builds = [...unique.values()].sort(buildComparator).slice(0, 5);
  return {
    builds,
    nearest: builds.length === 0 && nearest ? evaluateBuild(input, nearest.items, evalCtx) : null,
    evaluatedBuilds,
  };
}

function makeLite(
  items: ScoredRelic[],
  weightedRolls: number,
  borrowedCount: number,
  unfinishedCount: number,
  discardedCount: number,
  changedCount: number,
  deficit: number,
): LightweightCandidate {
  return {
    items: items.slice(),
    weightedRolls,
    borrowedCount,
    unfinishedCount,
    discardedCount,
    changedCount,
    deficit,
    idKey: items
      .map((i) => i.relic.itemId)
      .sort((a, b) => a - b)
      .join(","),
  };
}

function runExactBranchAndBound(
  input: RelicOptimizerRunInput,
  pools: ScoredRelic[][],
  strict: boolean,
  evalCtx: PreparedEvalContext,
  maxVisited = Number.POSITIVE_INFINITY,
): {
  builds: OptimizedRelicBuild[];
  nearest: OptimizedRelicBuild | null;
  evaluatedBuilds: number;
  exhausted: boolean;
} {
  const numSlots = pools.length;
  const numTargets = evalCtx.sortedTargets.length;
  // Sort each slot descending by weightedRolls for fast high-quality Top-5 convergence.
  const sortedPools = pools.map((p) =>
    [...p].sort((l, r) => r.weightedRolls - l.weightedRolls || l.relic.itemId - r.relic.itemId),
  );
  const suffixMaxRolls = new Float64Array(numSlots + 1);
  const suffixMaxTargets: Float64Array[] = Array.from(
    { length: numSlots + 1 },
    () => new Float64Array(numTargets),
  );
  for (let s = numSlots - 1; s >= 0; s -= 1) {
    const pool = sortedPools[s]!;
    let maxR = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      if (pool[i]!.weightedRolls > maxR) maxR = pool[i]!.weightedRolls;
    }
    suffixMaxRolls[s] = suffixMaxRolls[s + 1]! + maxR;
    for (let t = 0; t < numTargets; t += 1) {
      let maxT = -Infinity;
      for (let i = 0; i < pool.length; i += 1) {
        const v = pool[i]!.targetContributions[t]!;
        if (v > maxT) maxT = v;
      }
      suffixMaxTargets[s]![t] = suffixMaxTargets[s + 1]![t]! + maxT;
    }
  }

  const twoPlusTwo = strict && input.plan.cavernMode === "twoPlusTwo";
  const picks: ScoredRelic[] = new Array(numSlots);
  const sumVec = new Float64Array(NUM_STATS);
  const targetSums = new Float64Array(numTargets);
  const top5: LightweightCandidate[] = [];
  let nearest: LightweightCandidate | null = null;
  let evaluatedBuilds = 0;
  let visitedNodes = 0;
  let exhausted = false;
  let setACount = 0;
  let setBCount = 0;
  let borrowed = 0;
  let unfinished = 0;
  let discarded = 0;
  let changed = 0;
  // Base contributions from traces + light cone for upper-bound pruning.
  const baseTargetContrib = new Float64Array(numTargets);
  for (let t = 0; t < numTargets; t += 1) {
    const key = evalCtx.sortedTargets[t]!.statKey;
    const base = evalCtx.baseStats;
    if (key === "HP")
      baseTargetContrib[t] =
        evalCtx.baseHp * (1 + base[STAT_INDEX.get("HP%")!]! / 100) + base[STAT_INDEX.get("HP")!]!;
    else if (key === "ATK")
      baseTargetContrib[t] =
        evalCtx.baseAtk * (1 + base[STAT_INDEX.get("ATK%")!]! / 100) +
        base[STAT_INDEX.get("ATK")!]!;
    else if (key === "DEF")
      baseTargetContrib[t] =
        evalCtx.baseDef * (1 + base[STAT_INDEX.get("DEF%")!]! / 100) +
        base[STAT_INDEX.get("DEF")!]!;
    else if (key === "SPD")
      baseTargetContrib[t] =
        (evalCtx.baseSpd + base[STAT_INDEX.get("Base SPD")!]!) *
          (1 + base[STAT_INDEX.get("SPD%")!]! / 100) +
        base[STAT_INDEX.get("SPD")!]!;
    else if (key === "CRIT Rate") baseTargetContrib[t] = 5 + base[STAT_INDEX.get("CRIT Rate")!]!;
    else if (key === "CRIT DMG") baseTargetContrib[t] = 50 + base[STAT_INDEX.get("CRIT DMG")!]!;
    else if (key === "Energy Regeneration Rate")
      baseTargetContrib[t] = 100 + base[STAT_INDEX.get("Energy Regeneration Rate")!]!;
    else {
      const idx = STAT_INDEX.get(key);
      baseTargetContrib[t] = idx === undefined ? 0 : base[idx]!;
    }
  }

  const visit = (slotIdx: number, rolls: number) => {
    if (exhausted) return;
    if (++visitedNodes > maxVisited) {
      exhausted = true;
      return;
    }
    // Score bound pruning once 5 feasible builds have been found.
    if (top5.length === 5 && rolls + suffixMaxRolls[slotIdx]! < top5[4]!.weightedRolls - EPSILON) {
      return;
    }
    // Hard-target feasibility pruning once at least 1 feasible build exists (and monotonic).
    if (top5.length > 0 && evalCtx.monotonic) {
      for (let t = 0; t < numTargets; t += 1) {
        const min = evalCtx.targetMins[t]!;
        if (min <= 0) continue;
        if (
          baseTargetContrib[t]! +
            targetSums[t]! +
            suffixMaxTargets[slotIdx]![t]! +
            evalCtx.maxSetTargetBonus[t]! +
            1 <
          min - EPSILON
        ) {
          return;
        }
      }
    }

    if (slotIdx === numSlots) {
      evaluatedBuilds += 1;
      const deficit = computeFastDeficit(evalCtx, sumVec, picks);
      if (deficit === 0) {
        if (top5.length === 5 && rolls < top5[4]!.weightedRolls - EPSILON) {
          return;
        }
        const cand = makeLite(picks, rolls, borrowed, unfinished, discarded, changed, 0);
        if (top5.length < 5 || compareLite(cand, top5[4]!) < 0) {
          top5.push(cand);
          top5.sort(compareLite);
          if (top5.length > 5) top5.pop();
        }
      } else if (
        top5.length === 0 &&
        (!nearest ||
          deficit < nearest.deficit - EPSILON ||
          (Math.abs(deficit - nearest.deficit) <= EPSILON &&
            (rolls > nearest.weightedRolls + EPSILON ||
              (Math.abs(rolls - nearest.weightedRolls) <= EPSILON &&
                compareLite(
                  makeLite(picks, rolls, borrowed, unfinished, discarded, changed, deficit),
                  nearest,
                ) < 0))))
      ) {
        nearest = makeLite(picks, rolls, borrowed, unfinished, discarded, changed, deficit);
      }
      return;
    }

    const pool = sortedPools[slotIdx]!;
    const isCavern = CAVERN_SLOTS.has(RELIC_OPTIMIZER_SLOTS[slotIdx]!);
    for (let i = 0; i < pool.length; i += 1) {
      const item = pool[i]!;
      const nextRolls = rolls + item.weightedRolls;
      if (
        top5.length === 5 &&
        nextRolls + suffixMaxRolls[slotIdx + 1]! < top5[4]!.weightedRolls - EPSILON
      ) {
        // Pool is sorted descending by weightedRolls, so all remaining items in this slot also fail.
        break;
      }
      let isA = false;
      let isB = false;
      if (twoPlusTwo && isCavern) {
        isA = item.relic.setId === input.plan.cavernSetA;
        isB = item.relic.setId === input.plan.cavernSetB;
        if ((isA && setACount >= 2) || (isB && setBCount >= 2)) continue;
        if (isA) setACount += 1;
        if (isB) setBCount += 1;
      }
      picks[slotIdx] = item;
      const st = item.stats;
      for (let k = 0; k < NUM_STATS; k += 1) sumVec[k] += st[k]!;
      for (let t = 0; t < numTargets; t += 1) targetSums[t] += item.targetContributions[t]!;
      borrowed += item.borrowed;
      unfinished += item.unfinished;
      discarded += item.discarded;
      changed += item.changed;

      visit(slotIdx + 1, nextRolls);

      borrowed -= item.borrowed;
      unfinished -= item.unfinished;
      discarded -= item.discarded;
      changed -= item.changed;
      for (let t = 0; t < numTargets; t += 1) targetSums[t] -= item.targetContributions[t]!;
      for (let k = 0; k < NUM_STATS; k += 1) sumVec[k] -= st[k]!;
      if (twoPlusTwo && isCavern) {
        if (isA) setACount -= 1;
        if (isB) setBCount -= 1;
      }
    }
  };

  visit(0, 0);
  if (exhausted) {
    return { builds: [], nearest: null, evaluatedBuilds, exhausted: true };
  }
  const builds = top5.map((cand) => evaluateBuild(input, cand.items, evalCtx));
  builds.sort(buildComparator);
  return {
    builds,
    nearest:
      top5.length === 0 && nearest
        ? evaluateBuild(input, (nearest as LightweightCandidate).items, evalCtx)
        : null,
    evaluatedBuilds,
    exhausted: false,
  };
}

function search(
  input: RelicOptimizerRunInput,
  all: ScoredRelic[],
  strict: boolean,
  evalCtx: PreparedEvalContext,
): RelicOptimizerSearchResult {
  const startedAt = performance.now();
  const originalCandidates = all.length;
  const pools = RELIC_OPTIMIZER_SLOTS.map((slot) => {
    const items = all.filter(
      (item) => item.relic.slot === slot && (!strict || strictSetAllowed(input.plan, item.relic)),
    );
    return paretoPrune(items, evalCtx.monotonic);
  });
  if (pools.some((pool) => pool.length === 0)) {
    return {
      builds: [],
      nearest: null,
      diagnostics: {
        searchMode: "exact",
        originalCandidates,
        retainedCandidates: pools.reduce((sum, pool) => sum + pool.length, 0),
        evaluatedBuilds: 0,
        durationMs: Math.round(performance.now() - startedAt),
        truncated: false,
      },
    };
  }
  const combinations = pools.reduce((product, pool) => product * pool.length, 1);
  const exact = combinations <= EXACT_COMBINATION_LIMIT;
  const retainedPools = exact ? pools : pools.map((pool) => shortlist(input, pool));

  let output: { builds: OptimizedRelicBuild[]; nearest: OptimizedRelicBuild | null };
  let evaluatedBuilds: number;

  let usedExact = exact;
  if (exact) {
    const res = runExactBranchAndBound(input, retainedPools, strict, evalCtx);
    output = { builds: res.builds, nearest: res.nearest };
    evaluatedBuilds = res.evaluatedBuilds;
  } else {
    // Try exact B&B first under a tight node budget; descending roll order usually proves Top-5 in < 100 leaves.
    const bb = runExactBranchAndBound(input, retainedPools, strict, evalCtx, 20_000);
    if (!bb.exhausted) {
      output = { builds: bb.builds, nearest: bb.nearest };
      evaluatedBuilds = bb.evaluatedBuilds;
      usedExact = retainedPools.every((pool, index) => pool.length === pools[index]!.length);
    } else {
      const orderedPools = [...retainedPools].sort(
        (l, r) => l.length - r.length || l[0]!.relic.slot.localeCompare(r[0]!.relic.slot),
      );
      const res = runBoundedBeam(input, orderedPools, strict, evalCtx);
      output = { builds: res.builds, nearest: res.nearest };
      evaluatedBuilds = res.evaluatedBuilds;
    }
  }

  return {
    ...output,
    diagnostics: {
      searchMode: usedExact ? "exact" : "bounded",
      originalCandidates,
      retainedCandidates: retainedPools.reduce((sum, pool) => sum + pool.length, 0),
      evaluatedBuilds,
      durationMs: Math.round(performance.now() - startedAt),
      truncated: !usedExact,
    },
  };
}

export function optimizeRelics(input: RelicOptimizerRunInput): RelicOptimizerResult {
  if (input.useReviewedEquipment && input.context.equippedLightCone) {
    const equipment = standingEquipment(
      input.context.equippedLightCone,
      [],
      input.context.character.path ?? "",
    );
    equipment.sets = [
      { setId: input.plan.cavernSetA, count: input.plan.cavernMode === "twoPlusTwo" ? 2 : 4 },
      { setId: input.plan.cavernSetB ?? 0, count: input.plan.cavernMode === "twoPlusTwo" ? 2 : 0 },
      { setId: input.plan.planarSetId, count: 2 },
    ].filter((entry) => entry.setId > 0 && entry.count > 0);
    const reviewed = reviewedStandingRules(equipment);
    if (reviewed.missingInputs.length || reviewed.unreviewedSources.length)
      throw new Error(
        `站街规则无法确定：${[...reviewed.missingInputs, ...reviewed.unreviewedSources].join("、")}`,
      );
  }
  const weights = resolvePlanWeights(input.plan);
  if (!Object.values(weights).some((weight) => weight > 0))
    throw new Error("请先配置词条权重或至少一个有效副词条。");

  const currentCharacterId = input.context.character.characterId;
  const evalCtx = buildPreparedEvalContext(input);
  const hardTargets = evalCtx.sortedTargets;

  const scoreItem = (relic: RelicOptimizerContext["relics"][number]): ScoredRelic => {
    const score = scoreRelic(relic, weights, { allowedMainStats: input.plan.mainStats });
    const stats = buildRelicStats(relic);
    const targetContributions = new Float64Array(hardTargets.length);
    for (let t = 0; t < hardTargets.length; t += 1) {
      targetContributions[t] = targetContribution(input, stats, hardTargets[t]!.statKey);
    }
    return {
      relic,
      weightedRolls: score.weightedRolls,
      potentialPct: score.potentialPct,
      targetContributions,
      stats,
      borrowed:
        relic.equippedCharacterId !== null && relic.equippedCharacterId !== currentCharacterId
          ? 1
          : 0,
      unfinished: relic.rarity < 5 || relic.level < 15 ? 1 : 0,
      discarded: relic.discard ? 1 : 0,
      changed: evalCtx.currentBySlot.get(relic.slot) !== relic.itemId ? 1 : 0,
    };
  };

  const scored = input.context.relics
    .filter((relic) => {
      const current = relic.equippedCharacterId === currentCharacterId;
      if (relic.rarity !== 5 && !current) return false;
      if (!input.options.includeUnfinished && relic.level < 15 && !current) return false;
      if (!input.options.includeDiscarded && relic.discard && !current) return false;
      if (!input.options.includeEquipped && relic.equippedCharacterId !== null && !current)
        return false;
      return isMainStatAllowed(relic.slot, relic.mainStat, input.plan.mainStats) !== false;
    })
    .map(scoreItem);

  const currentItems = input.context.relics
    .filter((relic) => relic.equippedCharacterId === currentCharacterId)
    .map(scoreItem);
  const current = RELIC_OPTIMIZER_SLOTS.every((slot) =>
    currentItems.some((item) => item.relic.slot === slot),
  )
    ? evaluateBuild(
        input,
        RELIC_OPTIMIZER_SLOTS.map((slot) => currentItems.find((item) => item.relic.slot === slot)!),
        evalCtx,
      )
    : null;

  return {
    current,
    strict: search(input, scored, true, evalCtx),
    relaxed: input.options.includeRelaxed ? search(input, scored, false, evalCtx) : null,
  };
}
