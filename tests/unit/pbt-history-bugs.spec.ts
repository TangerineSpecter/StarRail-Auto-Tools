// @vitest-environment node
import { describe, expect, it } from "vitest";
import { forAll, shrinkNumber } from "../helpers/pbt";
import {
  actionAxisHorizon,
  actionCycleAt,
  countStaticActions,
  simulateStaticActionAxis,
} from "@/shared/utils/action-axis";
import {
  calculateBreakDamage,
  calculateDefenseMultiplier,
  calculateDirectDamage,
  calculateDotDamage,
  calculateElationDamage,
  calculateSuperBreakDamage,
  runMonteCarloSimulation,
  DEFAULT_ENEMY_PRESET,
} from "@/shared/utils/combat";
import {
  enhancementHitsOnLine,
  formatEnhancementHitBadge,
  idealPotentialUnits,
  isMainStatAllowed,
  qualityUnitsOnLine,
  scoreRelic,
  SUBSTAT_KEYS,
  totalRollsOnLine,
  usesEnhancementHitCount,
} from "@/shared/utils/relic-score";
import {
  probabilityOfInitialSubs,
  probabilitySubAboveScore,
} from "@/shared/utils/relic-score/est-tbp";
import { expectedWeightedRollsAfterReroll } from "@/shared/utils/relic-score/reroll";
import { calculateStandingStats, staticSetStats } from "@/shared/utils/standing-stats";
import { reviewedStandingRules, standingEquipment } from "@/shared/utils/standing-rule-catalogue";
import { evaluateExpression } from "@/shared/utils/catalogue-rules";
import { effectiveSubstatCounts, lowestTargetPercent } from "@/features/build-planner/progress";
import { optimizeRelics } from "@/shared/utils/relic-optimizer";
import { detectDevicePosture } from "@/mobile/device-posture";
import type { RuleExpression } from "@/shared/contracts/catalogue-rules";
import relicSetsJson from "@/data/relic-sets.json";

const ALL_MAIN_STATS = [
  "HP",
  "ATK",
  "HP%",
  "ATK%",
  "DEF%",
  "SPD",
  "CRIT Rate",
  "CRIT DMG",
  "Break Effect",
  "Effect Hit Rate",
  "Effect RES",
];
const SUBS_NO_MAIN = (main: string) => SUBSTAT_KEYS.filter((k) => k !== main);

function randomWeights(rng: ReturnType<typeof import("../helpers/pbt").createRng>) {
  const w: Record<string, number> = {};
  for (const k of SUBSTAT_KEYS) {
    if (rng.bool(0.45)) w[k] = rng.pick([0.25, 0.5, 0.75, 1]);
  }
  return w;
}

describe("PBT: Historical Bug Fixes & Formal Invariants", () => {
  it("I1 (Phase 1 bug): simulateStaticActionAxis events stay within [1..cycles] & match O(1) countStaticActions", () => {
    forAll(
      "action-axis-bounds-and-count",
      (rng) => ({
        speed: rng.float(40, 320),
        cycles: rng.int(1, 10),
        initialAdvance: rng.bool(0.3) ? 0 : rng.float(0, 1),
      }),
      ({ speed, cycles, initialAdvance }) => {
        const events = simulateStaticActionAxis({ speed, cycles, initialAdvance });
        const count = countStaticActions({ speed, cycles, initialAdvance });
        const horizon = actionAxisHorizon(cycles);
        expect(count).toBe(events.length);
        for (let i = 0; i < events.length; i += 1) {
          const e = events[i]!;
          expect(e.ordinal).toBe(i + 1);
          expect(e.cycle).toBeGreaterThanOrEqual(1);
          expect(e.cycle).toBeLessThanOrEqual(cycles);
          expect(e.actionValue).toBeLessThanOrEqual(horizon + 1e-9);
          if (i > 0) expect(e.actionValue).toBeGreaterThan(events[i - 1]!.actionValue);
        }
        // Boundary monotonicity: exact boundary belongs to ending cycle
        expect(actionCycleAt(horizon)).toBe(cycles);
      },
      { runs: 300, seed: 101 },
    );
  });

  it("I2 (Phase 1 bug): lowestTargetPercent is never Infinity and equals min or 0 for empty", () => {
    expect(lowestTargetPercent([])).toBe(0);
    forAll(
      "lowest-target-percent",
      (rng) =>
        Array.from({ length: rng.int(0, 8) }, () => ({
          percent: rng.bool(0.2) ? null : rng.float(0, 200),
        })),
      (targets) => {
        const v = lowestTargetPercent(targets);
        expect(Number.isFinite(v)).toBe(true);
        if (targets.length === 0) expect(v).toBe(0);
        else {
          for (const t of targets) expect(v).toBeLessThanOrEqual(t.percent ?? 0);
        }
      },
      { runs: 200, seed: 102 },
    );
  });

  it("I3 (47ef311): standing stat key normalization strips trailing underscores & never emits NaN/Infinity", () => {
    forAll(
      "standing-stats-key-norm",
      (rng) => ({
        baseHp: rng.int(500, 2000),
        baseAtk: rng.int(300, 1000),
        baseDef: rng.int(300, 900),
        baseSpd: rng.int(80, 130),
        traceKey: rng.pick(["HP%_", "ATK%_", "DEF%_", "SPD_", "CRIT Rate_", "Effect Hit Rate_"]),
        traceVal: rng.float(0, 0.5),
      }),
      (s) => {
        const stats = calculateStandingStats({
          characterBase: {
            hp: s.baseHp,
            attack: s.baseAtk,
            defense: s.baseDef,
            speed: s.baseSpd,
            taunt: 100,
          },
          lightConeBase: { hp: 800, attack: 500, defense: 400 },
          relics: [],
          traces: [
            { key: s.traceKey, value: s.traceKey === "SPD_" ? s.traceVal * 20 : s.traceVal },
          ],
        });
        for (const st of stats) {
          expect(st.key.endsWith("_")).toBe(false);
          expect(Number.isFinite(st.value)).toBe(true);
          expect(st.value).toBeGreaterThanOrEqual(0);
        }
      },
      { runs: 150, seed: 103 },
    );
  });

  it("I4 (a1ea7a9 / 244ea65): enhancementHitsOnLine ∈ [0,5], qualityUnits ∈ [0.8r, 1.0r], effectiveSubstatCounts uses total rolls", () => {
    forAll(
      "roll-and-hit-invariants",
      (rng) => {
        const legacy = rng.bool(0.4);
        const count = legacy ? rng.int(0, 6) : rng.int(1, 7);
        return {
          legacy,
          stat: {
            key: rng.pick(SUBSTAT_KEYS),
            count,
            step: rng.int(-2, 20),
            kind: "normal" as const,
          },
        };
      },
      ({ legacy, stat }) => {
        const rolls = totalRollsOnLine(stat, { enhancementHits: legacy });
        const hits = enhancementHitsOnLine(stat, { enhancementHits: legacy });
        const q = qualityUnitsOnLine(stat, { enhancementHits: legacy });
        expect(rolls).toBeGreaterThanOrEqual(1);
        expect(hits).toBeGreaterThanOrEqual(0);
        expect(hits).toBeLessThanOrEqual(5);
        expect(q).toBeGreaterThanOrEqual(rolls * 0.8 - 1e-9);
        expect(q).toBeLessThanOrEqual(rolls * 1.0 + 1e-9);
        const badge = formatEnhancementHitBadge(hits);
        if (hits === 0) expect(badge).toBeNull();
        else if (hits === 5) expect(badge).toBe("MAX");
        else expect(badge).toBe(`+${hits}`);
      },
      { runs: 250, seed: 104 },
    );

    // Documented legacy counterexample check: count === 0 forces enhancement-hit mode
    expect(usesEnhancementHitCount([{ key: "SPD", count: 0, kind: "normal" }])).toBe(true);
    expect(
      effectiveSubstatCounts(
        [
          {
            substats: [
              { kind: "normal", key: "SPD", count: 0 },
              { kind: "normal", key: "CRIT Rate", count: 2 },
            ],
          },
        ],
        ["SPD", "CRIT Rate"],
      ),
    ).toEqual([
      { key: "SPD", count: 1 },
      { key: "CRIT Rate", count: 3 },
    ]);
  });

  it("I5 (relic score bounds): 0 ≤ weightedRolls ≤ maxWeightedRolls & fixed slots always validate main stat", () => {
    forAll(
      "relic-score-bounds",
      (rng) => {
        const slot = rng.pick(["Head", "Hands", "Body", "Feet", "PlanarSphere", "LinkRope"]);
        const mainStat =
          slot === "Head" ? "HP" : slot === "Hands" ? "ATK" : rng.pick(ALL_MAIN_STATS);
        const pool = rng.shuffle(SUBS_NO_MAIN(mainStat)).slice(0, 4);
        const counts = [1, 1, 1, 1];
        for (let u = 0; u < 5; u += 1) counts[rng.int(0, 3)] += 1;
        return {
          relic: {
            slot,
            mainStat,
            rarity: 5,
            level: 15,
            substats: pool.map((key, i) => ({
              kind: "normal",
              key,
              count: counts[i]!,
              step: rng.int(0, counts[i]! * 2),
            })),
          },
          weights: randomWeights(rng),
        };
      },
      ({ relic, weights }) => {
        const res = scoreRelic(relic, weights);
        expect(res.weightedRolls).toBeGreaterThanOrEqual(0);
        expect(res.weightedRolls).toBeLessThanOrEqual(res.maxWeightedRolls + 1e-9);
        expect(res.perfectionPct).toBeGreaterThanOrEqual(0);
        expect(res.perfectionPct).toBeLessThanOrEqual(100 + 1e-9);
        expect(res.maxWeightedRolls).toBeCloseTo(idealPotentialUnits(relic.mainStat, weights), 9);
        if (relic.slot === "Head") expect(isMainStatAllowed("Head", "HP", {})).toBe(true);
        if (relic.slot === "Hands") expect(isMainStatAllowed("Hands", "ATK", {})).toBe(true);
      },
      { runs: 250, seed: 105 },
    );
  });

  it("I6 (est-tbp & reroll): probability normalization, monotonicity, and linearity identity", () => {
    for (const mainStat of ["HP", "ATK", "SPD", "CRIT Rate"]) {
      const pool = SUBS_NO_MAIN(mainStat);
      let sum = 0;
      for (let a = 0; a < pool.length; a += 1) {
        for (let b = a + 1; b < pool.length; b += 1) {
          for (let c = b + 1; c < pool.length; c += 1) {
            for (let d = c + 1; d < pool.length; d += 1) {
              sum += probabilityOfInitialSubs(mainStat, [pool[a]!, pool[b]!, pool[c]!, pool[d]!]);
            }
          }
        }
      }
      expect(sum).toBeCloseTo(1, 9);
    }

    forAll(
      "est-tbp-monotonicity-and-reroll-linearity",
      (rng) => {
        const mainStat = rng.pick(ALL_MAIN_STATS);
        const w1 = randomWeights(rng);
        const w2 = randomWeights(rng);
        const s1 = rng.float(0, 6);
        const s2 = s1 + rng.float(0, 4);
        return { mainStat, w1, w2, s1, s2 };
      },
      ({ mainStat, w1, w2, s1, s2 }) => {
        const p1 = probabilitySubAboveScore(mainStat, w1, s1);
        const p2 = probabilitySubAboveScore(mainStat, w1, s2);
        expect(p1).toBeGreaterThanOrEqual(0);
        expect(p1).toBeLessThanOrEqual(1);
        expect(p2).toBeGreaterThanOrEqual(0);
        expect(p2).toBeLessThanOrEqual(1);
        expect(p1).toBeGreaterThanOrEqual(p2 - 1e-9);

        // Linearity: E[w1 + w2] == E[w1] + E[w2]
        const wSum: Record<string, number> = {};
        for (const k of SUBSTAT_KEYS) wSum[k] = (w1[k] ?? 0) + (w2[k] ?? 0);
        expect(expectedWeightedRollsAfterReroll(mainStat, wSum)).toBeCloseTo(
          expectedWeightedRollsAfterReroll(mainStat, w1) +
            expectedWeightedRollsAfterReroll(mainStat, w2),
          9,
        );
      },
      { runs: 100, seed: 106 },
    );
  });

  it("I7 (Phase 1 bug): combat formulas stay finite, non-negative, ordered, even on extreme/negative inputs", () => {
    forAll(
      "combat-formulas-domain-safety",
      (rng) => ({
        atkLvl: rng.int(-50, 120),
        enemyLvl: rng.int(-50, 120),
        atk: rng.float(0, 8000),
        scaling: rng.float(0, 5),
        cr: rng.float(-1, 2),
        cd: rng.float(-2, 4),
        defPen: rng.float(-0.5, 2),
        res: rng.float(-1, 2),
        resPen: rng.float(-1, 2),
        vuln: rng.float(-1, 5),
        coeff: rng.float(-2, 3),
        broken: rng.bool(),
      }),
      (x) => {
        const def = calculateDefenseMultiplier(x.atkLvl, x.enemyLvl, x.defPen);
        expect(Number.isFinite(def)).toBe(true);
        expect(def).toBeGreaterThan(0);
        expect(def).toBeLessThanOrEqual(1);

        const direct = calculateDirectDamage({
          element: "fire",
          attackerLevel: x.atkLvl,
          enemyLevel: x.enemyLvl,
          atk: x.atk,
          hp: 0,
          def: 0,
          atkScaling: x.scaling,
          critRate: x.cr,
          critDamage: x.cd,
          genericDamageBoost: 0.2,
          elementDamageBoost: 0.2,
          defensePenetration: x.defPen,
          enemyResistance: x.res,
          resistancePenetration: x.resPen,
          vulnerability: x.vuln,
          coefficient: x.coeff,
          weaknessBroken: x.broken,
        });
        expect(Number.isFinite(direct.expectedDamage)).toBe(true);
        expect(direct.nonCritDamage).toBeGreaterThanOrEqual(0);
        expect(direct.expectedDamage).toBeGreaterThanOrEqual(direct.nonCritDamage - 1e-9);
        expect(direct.critDamage).toBeGreaterThanOrEqual(direct.expectedDamage - 1e-9);

        const dot = calculateDotDamage({
          element: "fire",
          attackerLevel: x.atkLvl,
          enemyLevel: x.enemyLvl,
          atk: x.atk,
          atkScaling: x.scaling,
          genericDamageBoost: 0.2,
          elementDamageBoost: 0.2,
          defensePenetration: x.defPen,
          enemyResistance: x.res,
          resistancePenetration: x.resPen,
          vulnerability: x.vuln,
          tickCoefficient: x.coeff,
          weaknessBroken: x.broken,
        });
        expect(dot.expectedDamage).toBeGreaterThanOrEqual(0);

        const brk = calculateBreakDamage({
          element: "physical",
          attackerLevel: x.atkLvl,
          enemyLevel: x.enemyLvl,
          enemyMaxToughness: x.coeff * 100,
          breakEffect: 1.0,
          defensePenetration: x.defPen,
          enemyResistance: x.res,
          resistancePenetration: x.resPen,
          vulnerability: x.vuln,
          specialScaling: x.coeff,
        });
        expect(brk.expectedDamage).toBeGreaterThanOrEqual(0);

        const sb = calculateSuperBreakDamage({
          element: "fire",
          attackerLevel: x.atkLvl,
          enemyLevel: x.enemyLvl,
          toughnessDamage: 30,
          breakEfficiencyBoost: 0.5,
          breakEffect: 1.0,
          superBreakModifier: 1.0,
          defensePenetration: x.defPen,
          enemyResistance: x.res,
          resistancePenetration: x.resPen,
          vulnerability: x.vuln,
          weaknessBroken: x.broken,
        });
        expect(sb.expectedDamage).toBeGreaterThanOrEqual(0);

        const el = calculateElationDamage({
          element: "quantum",
          attackerLevel: x.atkLvl,
          enemyLevel: x.enemyLvl,
          elationScaling: x.scaling,
          elation: 0.5,
          critRate: x.cr,
          critDamage: x.cd,
          defensePenetration: x.defPen,
          enemyResistance: x.res,
          resistancePenetration: x.resPen,
          vulnerability: x.vuln,
          weaknessBroken: x.broken,
        });
        expect(el.nonCritDamage).toBeGreaterThanOrEqual(0);
        expect(el.critDamage).toBeGreaterThanOrEqual(el.expectedDamage - 1e-9);
      },
      { runs: 250, seed: 107 },
    );
  });

  it("I8 (33fed19 / 47d1767 / Phase 1 bug): standing rules fail closed & conditional conversions do not leak", () => {
    // Conditional conversion must NOT apply
    const stats = calculateStandingStats({
      characterBase: { hp: 1000, attack: 1000, defense: 1000, speed: 100, taunt: 100 },
      lightConeBase: { hp: 0, attack: 0, defense: 0 },
      relics: [{ mainStat: "Effect Hit Rate", mainStatValue: 40, substats: [] }],
      traces: [],
      setEffects: ["进入战斗后，提高装备者等同于当前效果命中25%的攻击力，最多提高25%。"],
    });
    expect(stats.find((s) => s.key === "attack")?.value).toBe(1000);
    // Unconditional conversion MUST apply
    const uncond = calculateStandingStats({
      characterBase: { hp: 1000, attack: 1000, defense: 1000, speed: 100, taunt: 100 },
      lightConeBase: { hp: 0, attack: 0, defense: 0 },
      relics: [{ mainStat: "Effect Hit Rate", mainStatValue: 40, substats: [] }],
      traces: [],
      setEffects: [
        "使装备者的效果命中提高10%。同时提高装备者等同于当前效果命中25%的攻击力，最多提高25%。",
      ],
    });
    expect(uncond.find((s) => s.key === "attack")?.value).toBe(1125);
    // Static set parser caches deterministically
    expect(staticSetStats(["使装备者的暴击率提高8%。"])).toEqual(
      staticSetStats(["使装备者的暴击率提高8%。"]),
    );
    // Unknown light cone ID fails closed in reviewedStandingRules
    forAll(
      "reviewed-rules-fail-closed",
      (rng) => rng.int(90000, 99999),
      (unknownId) => {
        const res = reviewedStandingRules(
          standingEquipment({ templateId: unknownId, superimposition: 1 }, [], "Destruction"),
        );
        expect(res.contributions).toHaveLength(0);
        expect(res.unreviewedSources).toContain(`lightCone/${unknownId}`);
      },
      { runs: 50, seed: 108 },
    );
  });

  it("I9 (catalogue-rules): Strong Kleene 3-valued logic laws & total termination", () => {
    const tri = [true, false, null] as const;
    for (const a of tri) {
      for (const b of tri) {
        const andExpr: RuleExpression = {
          kind: "boolean",
          op: "and",
          operands: [
            { kind: "literal", value: a },
            { kind: "literal", value: b },
          ],
        };
        const orExpr: RuleExpression = {
          kind: "boolean",
          op: "or",
          operands: [
            { kind: "literal", value: a },
            { kind: "literal", value: b },
          ],
        };
        const deMorganLeft: RuleExpression = { kind: "not", operand: andExpr };
        const deMorganRight: RuleExpression = {
          kind: "boolean",
          op: "or",
          operands: [
            { kind: "not", operand: { kind: "literal", value: a } },
            { kind: "not", operand: { kind: "literal", value: b } },
          ],
        };
        const ctx = { parameters: {}, values: {} };
        expect(evaluateExpression(deMorganLeft, ctx)).toBe(evaluateExpression(deMorganRight, ctx));
        if (a === false || b === false) expect(evaluateExpression(andExpr, ctx)).toBe(false);
        if (a === true || b === true) expect(evaluateExpression(orExpr, ctx)).toBe(true);
      }
    }
    // Division by zero & inverted clamp return null
    expect(
      evaluateExpression(
        {
          kind: "arithmetic",
          op: "divide",
          left: { kind: "literal", value: 1 },
          right: { kind: "literal", value: 0 },
        },
        { parameters: {}, values: {} },
      ),
    ).toBeNull();
    expect(
      evaluateExpression(
        {
          kind: "clamp",
          value: { kind: "literal", value: 5 },
          min: { kind: "literal", value: 10 },
          max: { kind: "literal", value: 2 },
        },
        { parameters: {}, values: {} },
      ),
    ).toBeNull();
  });

  it("I10 (Phase 1 bug): detectDevicePosture partitions viewport space & respects w < h even if matchMedia lies", () => {
    const originalWindow = globalThis.window;
    try {
      forAll(
        "device-posture-partition",
        (rng) => ({
          w: rng.int(320, 1400),
          h: rng.int(320, 1200),
          mediaLandscape: rng.bool(),
          orient: rng.pick([undefined, 90, -90, 270] as const),
        }),
        ({ w, h, mediaLandscape, orient }) => {
          (globalThis as unknown as { window: unknown }).window = {
            innerWidth: w,
            innerHeight: h,
            orientation: orient,
            matchMedia: () => ({ matches: mediaLandscape }),
          };
          const posture = detectDevicePosture();
          const isLandscape = w !== h ? w > h : mediaLandscape;
          if (!isLandscape) {
            expect(posture === "portrait" || posture === "unfolded-portrait").toBe(true);
          } else {
            expect(
              posture === "unfolded-landscape" ||
                posture === "landscape-hinge-top" ||
                posture === "landscape-hinge-bottom",
            ).toBe(true);
          }
        },
        { runs: 250, seed: 110, shrink: (x) => shrinkNumber(x.w, 320).map((w) => ({ ...x, w })) },
      );
    } finally {
      (globalThis as unknown as { window: unknown }).window = originalWindow;
    }
  });

  it("I11 (Phase 1 bug): relic-optimizer exact mode handles non-monotonic set 124 and rarity<5 unfinished flag", () => {
    const slots = ["Head", "Hands", "Body", "Feet", "PlanarSphere", "LinkRope"];
    const set124 = relicSetsJson.sets.find((s) => s.id === 124)!;
    const relics = slots.map((slot, i) => ({
      itemId: 5000 + i,
      setId: i < 4 ? 124 : 301,
      name: `R${i}`,
      setName: i < 4 ? set124.name : "太空封印站",
      slot,
      rarity: i === 0 ? 4 : 5, // rarity < 5 must be flagged unfinished even at level 15
      level: 15,
      mainStat:
        slot === "Head" ? "HP" : slot === "Hands" ? "ATK" : slot === "Feet" ? "SPD" : "ATK%",
      mainStatValue:
        slot === "Head" ? 705.6 : slot === "Hands" ? 352.8 : slot === "Feet" ? 25.032 : 43.2,
      location: "1001",
      equippedCharacterId: 1001,
      locked: false,
      discard: false,
      substats: [{ kind: "normal", key: "CRIT Rate", value: 3, count: 1, step: 2 }],
    }));
    const res = optimizeRelics({
      context: {
        character: {
          characterId: 1001,
          name: "测试",
          path: "Preservation",
          level: 80,
          ascension: 6,
        },
        equippedLightCone: null,
        relics,
      },
      plan: {
        characterId: 1001,
        cavernMode: "fourPiece",
        cavernSetA: 124,
        cavernSetB: null,
        planarSetId: 301,
        mainStats: {},
        targets: [{ statKey: "SPD", minimum: 90, target: 120, priority: 1 }],
        effectiveSubstats: ["CRIT Rate"],
        substatWeights: { "CRIT Rate": 1 },
        note: "",
      },
      options: {
        includeEquipped: true,
        includeUnfinished: true,
        includeDiscarded: true,
        includeRelaxed: false,
      },
      characterBase: { hp: 1000, attack: 500, defense: 500, speed: 100, taunt: 100 },
      lightConeBase: { hp: 800, attack: 400, defense: 400 },
      traces: [],
      lightConeEffects: [],
      sets: relicSetsJson.sets,
    });
    expect(res.strict.builds[0]?.relics.find((r) => r.itemId === 5000)?.unfinished).toBe(true);
    expect(res.strict.builds[0]?.targetProgress[0]?.satisfied).toBe(true);
  });

  it("I12 (combat simulator determinism): identical seed produces identical Monte Carlo summary", () => {
    const team = [
      {
        characterId: 1310,
        name: "流萤",
        variantKey: "hsr/1310/destruction/base",
        element: "fire" as const,
        path: "毁灭",
        level: 80,
        eidolon: 0,
        abilityVersion: 0,
        skills: { basic: 6, skill: 10, ult: 10, talent: 10 },
        traces: {},
        maxEnergy: 240,
        sets: [{ setId: 119, name: "铁骑", pieces: 4 }],
        lightCone: null,
        standing: {
          level: 80,
          base: { hp: 1000, atk: 523, def: 600, speed: 104 },
          hp: 3200,
          atk: 2600,
          def: 1000,
          speed: 154,
          critRate: 0.2,
          critDamage: 0.6,
          breakEffect: 2.2,
          effectHitRate: 0,
          effectRes: 0,
          energyRegenRate: 0,
          healingBoost: 0,
          elation: 0,
          genericDamageBoost: 0,
          elementalDamageBoost: {},
          abilityDamageBoost: {},
          breakDamageBoost: 0,
          defensePenetration: 0,
          superBreakDefensePenetration: 0,
          resistancePenetration: 0,
          vulnerability: 0,
          breakVulnerability: 0,
          finalDamageBoost: 0,
          trueDamageModifier: 0,
          breakEfficiencyBoost: 0,
          superBreakModifier: 0,
        },
      },
    ];
    forAll(
      "combat-determinism-and-quantiles",
      (rng) => rng.int(1, 100000),
      (seed) => {
        const a = runMonteCarloSimulation(
          team,
          { cycles: 5, enemy: DEFAULT_ENEMY_PRESET, seed },
          8,
          false,
        );
        const b = runMonteCarloSimulation(
          team,
          { cycles: 5, enemy: DEFAULT_ENEMY_PRESET, seed },
          8,
          false,
        );
        expect(a.meanDamage).toBe(b.meanDamage);
        expect(a.p10Damage).toBe(b.p10Damage);
        expect(a.p90Damage).toBe(b.p90Damage);
        expect(a.minDamage).toBeLessThanOrEqual(a.p10Damage + 1e-6);
        expect(a.p10Damage).toBeLessThanOrEqual(a.p90Damage + 1e-6);
        expect(a.p90Damage).toBeLessThanOrEqual(a.maxDamage + 1e-6);
      },
      { runs: 12, seed: 112 },
    );
  });
});
