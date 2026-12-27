// Shared standing-stat calculation for inventory details and build planning.
import {
  reviewedStandingRules,
  standingConversionValue,
  type StandingEquipment,
} from "./standing-rule-catalogue";
export type StaticStatValue = {
  key: string;
  value: number;
};

export type EquippedRelicForStats = {
  mainStat: string;
  mainStatValue: number;
  substats?: Array<{ kind: string; key: string; value: number }>;
};

export type StandingStatsInput = {
  characterBase: { hp: number; attack: number; defense: number; speed: number; taunt: number };
  lightConeBase: { hp: number; attack: number; defense: number };
  relics: EquippedRelicForStats[];
  traces: StaticStatValue[];
  setEffects?: string[];
  /** 已装备光锥在当前叠影下的技能描述（仅解析无条件站街加成）。 */
  lightConeEffects?: string[];
  /** Reviewed ID-bound rules take precedence over legacy text compatibility inputs. */
  equipment?: StandingEquipment;
};

export type StandingStat = {
  key: string;
  label: string;
  value: number;
  unit: "flat" | "percent";
};

type Accumulator = {
  hpFlat: number;
  hpPercent: number;
  attackFlat: number;
  attackPercent: number;
  defenseFlat: number;
  defensePercent: number;
  baseSpeed: number;
  speed: number;
  speedPercent: number;
  percent: Float64Array;
};

const PERCENT_DEFS: ReadonlyArray<readonly [string, string, string]> = [
  ["CRIT Rate", "critRate", "暴击率"],
  ["CRIT DMG", "critDmg", "暴击伤害"],
  ["Effect Hit Rate", "effectHitRate", "效果命中"],
  ["Effect RES", "effectRes", "效果抵抗"],
  ["Break Effect", "breakEffect", "击破特攻"],
  ["Outgoing Healing Boost", "healingBoost", "治疗量加成"],
  ["Energy Regeneration Rate", "energyRegen", "能量恢复效率"],
  ["Physical DMG Boost", "physicalDmg", "物理伤害提高"],
  ["Fire DMG Boost", "fireDmg", "火属性伤害提高"],
  ["Ice DMG Boost", "iceDmg", "冰属性伤害提高"],
  ["Lightning DMG Boost", "lightningDmg", "雷属性伤害提高"],
  ["Wind DMG Boost", "windDmg", "风属性伤害提高"],
  ["Quantum DMG Boost", "quantumDmg", "量子属性伤害提高"],
  ["Imaginary DMG Boost", "imaginaryDmg", "虚数属性伤害提高"],
  ["All-Type RES PEN", "resPen", "全属性抗性穿透"],
];
const PERCENT_INDEX = new Map<string, number>(PERCENT_DEFS.map(([k], i) => [k, i]));
const CRIT_RATE_IDX = 0;
const CRIT_DMG_IDX = 1;
const EHR_IDX = 2;
const ERR_IDX = 6;

const traceKeyAliases: Record<string, string> = {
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

const BASE_SPEED_KEY = "Base SPD";

const canonicalKeys = new Set([
  "HP",
  "HP%",
  "ATK",
  "ATK%",
  "DEF",
  "DEF%",
  "SPD",
  "SPD%",
  BASE_SPEED_KEY,
  ...PERCENT_DEFS.map(([k]) => k),
]);

function normalizeKey(key: string): string {
  if (canonicalKeys.has(key)) return key;
  const trimmedKey = key.trim();
  if (canonicalKeys.has(trimmedKey)) return trimmedKey;
  const compactKey = trimmedKey.replace(/\s+/g, "");
  return traceKeyAliases[compactKey] ?? trimmedKey.replace(/_$/, "");
}

function addStat(accumulator: Accumulator, rawKey: string, value: number) {
  const key = normalizeKey(rawKey);
  if (!Number.isFinite(value)) return;

  if (key === "HP") accumulator.hpFlat += value;
  else if (key === "HP%") accumulator.hpPercent += value / 100;
  else if (key === "ATK") accumulator.attackFlat += value;
  else if (key === "ATK%") accumulator.attackPercent += value / 100;
  else if (key === "DEF") accumulator.defenseFlat += value;
  else if (key === "DEF%") accumulator.defensePercent += value / 100;
  else if (key === BASE_SPEED_KEY) accumulator.baseSpeed += value;
  else if (key === "SPD") accumulator.speed += value;
  else if (key === "SPD%") accumulator.speedPercent += value / 100;
  else {
    const idx = PERCENT_INDEX.get(key);
    if (idx !== undefined) accumulator.percent[idx] += value / 100;
  }
}

function addTraceStat(accumulator: Accumulator, stat: StaticStatValue) {
  const key = normalizeKey(stat.key);
  // 星穹铁道站的行迹值以小数记录百分比，而遗器值是 5.8 这种百分点。
  const value = key === "SPD" || key === BASE_SPEED_KEY ? stat.value : stat.value * 100;
  addStat(accumulator, key, value);
}

const setStatPatterns: Array<{ pattern: RegExp; key: string; percentage?: boolean }> = [
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?(?:生命值|生命上限)提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "HP%",
  },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?攻击力提高\s*(\d+(?:\.\d+)?)\s*%/, key: "ATK%" },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?防御力提高\s*(\d+(?:\.\d+)?)\s*%/, key: "DEF%" },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?基础速度提高\s*(\d+(?:\.\d+)?)\s*$/,
    key: BASE_SPEED_KEY,
    percentage: false,
  },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?速度提高\s*(\d+(?:\.\d+)?)\s*%/, key: "SPD%" },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?暴击率提高\s*(\d+(?:\.\d+)?)\s*%/, key: "CRIT Rate" },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?暴击伤害提高\s*(\d+(?:\.\d+)?)\s*%/, key: "CRIT DMG" },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?效果命中提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Effect Hit Rate",
  },
  { pattern: /^(?:(?:使)?装备者(?:的)?\s*)?效果抵抗提高\s*(\d+(?:\.\d+)?)\s*%/, key: "Effect RES" },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?击破特攻提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Break Effect",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?治疗量提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Outgoing Healing Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?能量恢复效率提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Energy Regeneration Rate",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?物理\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Physical DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?火\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Fire DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?冰\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Ice DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?雷\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Lightning DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?风\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Wind DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?量子\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Quantum DMG Boost",
  },
  {
    pattern: /^(?:(?:使)?装备者(?:的)?\s*)?虚数\s*属性伤害提高\s*(\d+(?:\.\d+)?)\s*%/,
    key: "Imaginary DMG Boost",
  },
];

/** Clauses that start combat/conditional triggers are not free standing bonuses. */
function isConditionalClause(clause: string): boolean {
  const text = clause.trim().replace(/^(?:并|且|同时|又)/u, "");
  if (!text) return false;
  if (/^(?:使)?在/u.test(text)) return true;
  if (/^(?:当|若|每有|每次|场上|进入战斗|战斗开始)/u.test(text)) return true;
  if (/后$/u.test(text) && /(?:消灭|击破|受到|击中|施放|攻击)/u.test(text)) return true;
  if (/时$/u.test(text) && /(?:施放|击中|受到|攻击|进入|提供治疗)/u.test(text)) return true;
  if (/^(?:使)?装备者对/u.test(text) || /^对/u.test(text)) return true;
  return false;
}

function normalizeEffectClause(clause: string): string {
  return clause
    .trim()
    .replace(/^(?:并|且|同时|又)/u, "")
    .trim();
}

const singleEffectStatCache = new Map<string, readonly StaticStatValue[]>();

function parseSingleEffectStats(effect: string): readonly StaticStatValue[] {
  const cached = singleEffectStatCache.get(effect);
  if (cached) return cached;
  const stats: StaticStatValue[] = [];
  for (const rawClause of effect.trim().split(/[。；，]/u)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    if (isConditionalClause(clause)) break;

    const normalized = normalizeEffectClause(clause);
    const definition = setStatPatterns.find(({ pattern }) => pattern.test(normalized));
    if (!definition) continue;

    const value = Number(normalized.match(definition.pattern)?.[1]);
    if (Number.isFinite(value)) {
      stats.push({
        key: definition.key,
        value: definition.percentage === false ? value : value / 100,
      });
    }
  }
  singleEffectStatCache.set(effect, stats);
  return stats;
}

/**
 * Parse unconditional standing bonuses from set/light-cone effect text.
 * Collects consecutive leading stat grants and stops at the first combat condition.
 */
export function staticSetStats(effects: string[]): StaticStatValue[] {
  const out: StaticStatValue[] = [];
  for (const effect of effects) {
    const parsed = parseSingleEffectStats(effect);
    for (let i = 0; i < parsed.length; i += 1) out.push(parsed[i]!);
  }
  return out;
}

/** Resolve the skill description for a light cone at the given superimposition (1–5). */
export function lightConeSkillEffect(
  skill: { effects: string[] } | null | undefined,
  superimposition: number | null | undefined,
): string | undefined {
  const effects = skill?.effects;
  if (!effects?.length) return undefined;
  const rank = Math.min(Math.max(superimposition ?? 1, 1), effects.length);
  return effects[rank - 1] || undefined;
}

function addStaticSetConversions(accumulator: Accumulator, effects: string[]) {
  for (const effect of effects) {
    for (const rawClause of effect.trim().split(/[。；]/u)) {
      const clause = rawClause.trim();
      if (!clause) continue;
      if (isConditionalClause(clause)) break;
      const match = clause.match(
        /提高装备者等同于当前效果命中\s*(\d+(?:\.\d+)?)\s*%\s*的攻击力，最多提高\s*(\d+(?:\.\d+)?)\s*%/u,
      );
      if (!match) continue;

      const ratio = Number(match[1]) / 100;
      const cap = Number(match[2]) / 100;
      if (!Number.isFinite(ratio) || !Number.isFinite(cap)) continue;
      accumulator.attackPercent += Math.min(
        Math.max(0, accumulator.percent[EHR_IDX]!) * ratio,
        cap,
      );
    }
  }
}

function floorToInteger(value: number): number {
  return Math.floor(value + 1e-6);
}

function truncatePercent(value: number): number {
  return Math.floor((value + 1e-6) * 10) / 10;
}

function accumulateStandingStats(input: StandingStatsInput): Accumulator {
  const accumulator: Accumulator = {
    hpFlat: 0,
    hpPercent: 0,
    attackFlat: 0,
    attackPercent: 0,
    defenseFlat: 0,
    defensePercent: 0,
    baseSpeed: 0,
    speed: 0,
    speedPercent: 0,
    percent: new Float64Array(PERCENT_DEFS.length),
  };

  for (const relic of input.relics) {
    addStat(accumulator, relic.mainStat, relic.mainStatValue);
    for (const substat of relic.substats ?? []) {
      if (substat.kind === "normal") addStat(accumulator, substat.key, substat.value);
    }
  }
  for (const trace of input.traces) addTraceStat(accumulator, trace);
  if (input.equipment) {
    const rules = reviewedStandingRules(input.equipment);
    for (const stat of rules.contributions) addTraceStat(accumulator, stat);
    for (const conversion of rules.conversions) {
      const inputValue =
        conversion.inputKey === "Max Energy"
          ? input.equipment.entityStats?.[conversion.inputKey]
          : (() => {
              const idx = PERCENT_INDEX.get(conversion.inputKey);
              return idx === undefined ? 0 : accumulator.percent[idx]!;
            })();
      if (inputValue === undefined) continue;
      const value = standingConversionValue(conversion, inputValue);
      addTraceStat(accumulator, { key: conversion.key, value });
    }
  } else {
    // Compatibility for existing callers/fixtures; application equipment paths use reviewed IDs.
    const passiveEffects = [...(input.setEffects ?? []), ...(input.lightConeEffects ?? [])];
    for (const stat of staticSetStats(passiveEffects)) addTraceStat(accumulator, stat);
    addStaticSetConversions(accumulator, passiveEffects);
  }

  return accumulator;
}

/** Exact standing SPD for breakpoint/action-axis calculations. Formatting must happen in the UI. */
export function calculateStandingSpeed(input: StandingStatsInput): number {
  const accumulator = accumulateStandingStats(input);
  return (
    (input.characterBase.speed + accumulator.baseSpeed) * (1 + accumulator.speedPercent) +
    accumulator.speed
  );
}

export function calculateStandingStats(input: StandingStatsInput): StandingStat[] {
  const accumulator = accumulateStandingStats(input);

  const baseHp = input.characterBase.hp + input.lightConeBase.hp;
  const baseAttack = input.characterBase.attack + input.lightConeBase.attack;
  const baseDefense = input.characterBase.defense + input.lightConeBase.defense;
  const stats: StandingStat[] = [
    {
      key: "hp",
      label: "生命值",
      value: floorToInteger(baseHp * (1 + accumulator.hpPercent) + accumulator.hpFlat),
      unit: "flat",
    },
    {
      key: "attack",
      label: "攻击力",
      value: floorToInteger(baseAttack * (1 + accumulator.attackPercent) + accumulator.attackFlat),
      unit: "flat",
    },
    {
      key: "defense",
      label: "防御力",
      value: floorToInteger(
        baseDefense * (1 + accumulator.defensePercent) + accumulator.defenseFlat,
      ),
      unit: "flat",
    },
    {
      key: "speed",
      label: "速度",
      value: floorToInteger(
        (input.characterBase.speed + accumulator.baseSpeed) * (1 + accumulator.speedPercent) +
          accumulator.speed,
      ),
      unit: "flat",
    },
    {
      key: "critRate",
      label: "暴击率",
      value: truncatePercent((0.05 + accumulator.percent[CRIT_RATE_IDX]!) * 100),
      unit: "percent",
    },
    {
      key: "critDmg",
      label: "暴击伤害",
      value: truncatePercent((0.5 + accumulator.percent[CRIT_DMG_IDX]!) * 100),
      unit: "percent",
    },
  ];

  for (let i = 2; i < PERCENT_DEFS.length; i += 1) {
    const base = i === ERR_IDX ? 1 : 0;
    const value = base + accumulator.percent[i]!;
    if (value) {
      const def = PERCENT_DEFS[i]!;
      stats.push({
        key: def[1],
        label: def[2],
        value: truncatePercent(value * 100),
        unit: "percent",
      });
    }
  }
  return stats;
}

export function formatStandingStat(stat: StandingStat): string {
  const value = Number.isInteger(stat.value) ? String(stat.value) : stat.value.toFixed(1);
  return stat.unit === "percent" ? `${value}%` : value;
}

export function isMaxStandingEquipment(
  character: { level: number; ascension: number },
  lightCone: { level: number; ascension: number } | null,
): boolean {
  return (
    character.level >= 80 &&
    character.ascension >= 6 &&
    Boolean(lightCone && lightCone.level >= 80 && lightCone.ascension >= 6)
  );
}
