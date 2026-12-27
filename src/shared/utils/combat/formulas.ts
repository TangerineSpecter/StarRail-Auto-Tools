import type { AbilityKind, CombatElement, DamageBreakdown, DamageKind } from "./types";

/** Level 80 base break damage constant aligned with docs/伤害计算功能设计.md. */
export const BREAK_BASE_CONSTANT_LV80 = 3767.5533;
/** Level 80 base elation damage constant aligned with docs/欢愉与速度公式说明.md. */
export const ELATION_BASE_CONSTANT_LV80 = 7535.107;

export const ELEMENT_BREAK_SCALING: Readonly<Record<CombatElement, number>> = {
  physical: 2.0,
  fire: 2.0,
  ice: 1.0,
  lightning: 1.0,
  wind: 1.5,
  quantum: 0.5,
  imaginary: 0.5,
};

export const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export function calculateDefenseMultiplier(
  attackerLevel: number,
  enemyLevel: number,
  defensePenetration: number,
): number {
  const c = Math.max(1, attackerLevel) + 20;
  return c / ((Math.max(1, enemyLevel) + 20) * Math.max(0, 1 - defensePenetration) + c);
}

export const calculateResistanceMultiplier = (enemyRes: number, resPen: number) =>
  1 - clamp(enemyRes - resPen, -1.0, 0.9);
export const calculateVulnerabilityMultiplier = (vuln: number) => 1 + clamp(vuln, 0, 2.5);
export const calculateBrokenMultiplier = (broken: boolean) => (broken ? 1.0 : 0.9);

interface SharedMultiplierInput {
  attackerLevel: number;
  enemyLevel: number;
  defensePenetration: number;
  enemyResistance: number;
  resistancePenetration: number;
  vulnerability: number;
  finalDamageBoost?: number;
  trueDamageModifier?: number;
}

function resolveMultipliers(i: SharedMultiplierInput, broken: boolean, dmgBoost = 1) {
  const brokenMultiplier = calculateBrokenMultiplier(broken);
  const defenseMultiplier = calculateDefenseMultiplier(
    i.attackerLevel,
    i.enemyLevel,
    i.defensePenetration,
  );
  const resistanceMultiplier = calculateResistanceMultiplier(
    i.enemyResistance,
    i.resistancePenetration,
  );
  const vulnerabilityMultiplier = calculateVulnerabilityMultiplier(i.vulnerability);
  const damageBoostMultiplier = Math.max(0, dmgBoost);
  const finalDamageMultiplier = Math.max(0, 1 + (i.finalDamageBoost ?? 0));
  const trueDamageMultiplier = Math.max(0, 1 + (i.trueDamageModifier ?? 0));
  return {
    brokenMultiplier,
    defenseMultiplier,
    resistanceMultiplier,
    vulnerabilityMultiplier,
    damageBoostMultiplier,
    finalDamageMultiplier,
    trueDamageMultiplier,
    product:
      brokenMultiplier *
      defenseMultiplier *
      resistanceMultiplier *
      vulnerabilityMultiplier *
      damageBoostMultiplier *
      finalDamageMultiplier *
      trueDamageMultiplier,
  };
}

function makeBreakdown(
  damageKind: DamageKind,
  element: CombatElement,
  baseDamage: number,
  m: ReturnType<typeof resolveMultipliers>,
  amount: number,
  critMultiplier = 1,
  critDamage = amount,
  actualDamage = amount,
  didCrit = false,
): DamageBreakdown {
  return {
    damageKind,
    element,
    baseDamage,
    brokenMultiplier: m.brokenMultiplier,
    defenseMultiplier: m.defenseMultiplier,
    resistanceMultiplier: m.resistanceMultiplier,
    vulnerabilityMultiplier: m.vulnerabilityMultiplier,
    damageBoostMultiplier: m.damageBoostMultiplier,
    finalDamageMultiplier: m.finalDamageMultiplier,
    trueDamageMultiplier: m.trueDamageMultiplier,
    critMultiplier,
    nonCritDamage: amount,
    critDamage,
    expectedDamage: amount,
    actualDamage,
    didCrit,
  };
}

function resolveCrit(preCrit: number, critRate: number, critDamage: number, critRoll?: number) {
  const cr = clamp(critRate, 0, 1);
  const cd = Math.max(0, critDamage);
  const critMultiplier = 1 + cr * cd;
  const crit = preCrit * (1 + cd);
  const expected = preCrit * critMultiplier;
  const didCrit = critRoll !== undefined && critRoll < cr;
  const actual = critRoll === undefined ? expected : didCrit ? crit : preCrit;
  return { critMultiplier, crit, expected, actual, didCrit };
}

export interface DirectDamageInput extends SharedMultiplierInput {
  element: CombatElement;
  damageKind?: "direct" | "additional";
  abilityKind?: AbilityKind;
  atk: number;
  hp: number;
  def: number;
  atkScaling: number;
  hpScaling?: number;
  defScaling?: number;
  flatBaseDamage?: number;
  critRate: number;
  critDamage: number;
  genericDamageBoost: number;
  elementDamageBoost: number;
  hitSpecificDamageBoost?: number;
  weaknessBroken: boolean;
  critRoll?: number;
  coefficient?: number;
}

export function calculateDirectDamage(input: DirectDamageInput): DamageBreakdown {
  const baseDamage = Math.max(
    0,
    input.atk * input.atkScaling +
      input.hp * (input.hpScaling ?? 0) +
      input.def * (input.defScaling ?? 0) +
      (input.flatBaseDamage ?? 0),
  );
  const m = resolveMultipliers(
    input,
    input.weaknessBroken,
    1 + input.genericDamageBoost + input.elementDamageBoost + (input.hitSpecificDamageBoost ?? 0),
  );
  const preCrit = baseDamage * m.product * Math.max(0, input.coefficient ?? 1);
  const c = resolveCrit(preCrit, input.critRate, input.critDamage, input.critRoll);
  return {
    ...makeBreakdown(
      input.damageKind ?? "direct",
      input.element,
      baseDamage,
      m,
      preCrit,
      c.critMultiplier,
      c.crit,
      c.actual,
      c.didCrit,
    ),
    expectedDamage: c.expected,
  };
}

export interface DotDamageInput extends SharedMultiplierInput {
  element: CombatElement;
  atk: number;
  atkScaling: number;
  genericDamageBoost: number;
  elementDamageBoost: number;
  hitSpecificDamageBoost?: number;
  weaknessBroken: boolean;
  tickCoefficient?: number;
}

export function calculateDotDamage(input: DotDamageInput): DamageBreakdown {
  const baseDamage = Math.max(0, input.atk * input.atkScaling);
  const m = resolveMultipliers(
    input,
    input.weaknessBroken,
    1 + input.genericDamageBoost + input.elementDamageBoost + (input.hitSpecificDamageBoost ?? 0),
  );
  const amount = baseDamage * m.product * Math.max(0, input.tickCoefficient ?? 1);
  return makeBreakdown("dot", input.element, baseDamage, m, amount);
}

export interface BreakDamageInput extends SharedMultiplierInput {
  element: CombatElement;
  enemyMaxToughness: number;
  breakEffect: number;
  specialScaling?: number;
  hitSpecificDamageBoost?: number;
  weaknessBrokenAtResolution?: boolean;
}

export function calculateBreakDamage(input: BreakDamageInput): DamageBreakdown {
  const baseDamage =
    BREAK_BASE_CONSTANT_LV80 *
    ELEMENT_BREAK_SCALING[input.element] *
    (0.5 + Math.max(0, input.enemyMaxToughness) / 120) *
    Math.max(0, input.specialScaling ?? 1);
  const m = resolveMultipliers(
    input,
    input.weaknessBrokenAtResolution ?? true,
    1 + (input.hitSpecificDamageBoost ?? 0),
  );
  const amount = baseDamage * Math.max(0, 1 + input.breakEffect) * m.product;
  return makeBreakdown("break", input.element, baseDamage, m, amount);
}

export interface SuperBreakDamageInput extends SharedMultiplierInput {
  element: CombatElement;
  toughnessDamage: number;
  fixedToughnessDamage?: number;
  breakEfficiencyBoost: number;
  breakEffect: number;
  superBreakModifier: number;
  hitSpecificDamageBoost?: number;
  weaknessBroken: boolean;
  allowWhileUnbroken?: boolean;
}

export function calculateSuperBreakDamage(input: SuperBreakDamageInput): DamageBreakdown {
  const effectiveToughnessDamage =
    Math.max(0, 1 + input.breakEfficiencyBoost) * Math.max(0, input.toughnessDamage) +
    Math.max(0, input.fixedToughnessDamage ?? 0);
  const baseDamage = (BREAK_BASE_CONSTANT_LV80 / 10) * effectiveToughnessDamage;
  const m = resolveMultipliers(
    input,
    input.weaknessBroken,
    1 + (input.hitSpecificDamageBoost ?? 0),
  );
  const inactiveReason =
    !input.weaknessBroken && !input.allowWhileUnbroken
      ? "enemy-not-broken"
      : input.superBreakModifier <= 0
        ? "modifier-is-zero"
        : effectiveToughnessDamage <= 0
          ? "no-toughness-damage"
          : undefined;
  const amount = inactiveReason
    ? 0
    : baseDamage * Math.max(0, 1 + input.breakEffect) * input.superBreakModifier * m.product;
  return {
    ...makeBreakdown("superBreak", input.element, baseDamage, m, amount),
    effectiveToughnessDamage,
    effectiveSuperBreakModifier: input.superBreakModifier,
    ...(inactiveReason ? { inactiveReason } : {}),
  };
}

export interface ElationDamageInput extends SharedMultiplierInput {
  element: CombatElement;
  elationScaling: number;
  elation: number;
  minElationOverride?: number;
  merrymaking?: number;
  punchline?: number;
  critRate: number;
  critDamage: number;
  weaknessBroken: boolean;
  critRoll?: number;
}

export function calculateElationDamage(input: ElationDamageInput): DamageBreakdown {
  const punchline = Math.max(0, input.punchline ?? 0);
  const baseDamage =
    ELATION_BASE_CONSTANT_LV80 *
    Math.max(0, input.elationScaling) *
    (1 + Math.max(input.elation, input.minElationOverride ?? 0)) *
    (1 + (input.merrymaking ?? 0)) *
    (1 + (5 * punchline) / (punchline + 240));
  const m = resolveMultipliers(input, input.weaknessBroken, 1);
  const preCrit = baseDamage * m.product;
  const c = resolveCrit(preCrit, input.critRate, input.critDamage, input.critRoll);
  return {
    ...makeBreakdown(
      "elation",
      input.element,
      baseDamage,
      m,
      preCrit,
      c.critMultiplier,
      c.crit,
      c.actual,
      c.didCrit,
    ),
    expectedDamage: c.expected,
  };
}

export const emptyDamageByKind = (): Record<DamageKind, number> => ({
  direct: 0,
  additional: 0,
  dot: 0,
  break: 0,
  superBreak: 0,
  elation: 0,
});
