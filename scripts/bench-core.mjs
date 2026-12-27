import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const outPath = process.argv[2] || null;
const label = process.argv[3] || "run";

const server = await createServer({
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false },
  appType: "custom",
});

try {
  const rerollMod = await server.ssrLoadModule("/src/shared/utils/relic-score/reroll.ts");
  const estTbpMod = await server.ssrLoadModule("/src/shared/utils/relic-score/est-tbp.ts");
  const optimizerMod = await server.ssrLoadModule("/src/shared/utils/relic-optimizer/index.ts");
  const standingMod = await server.ssrLoadModule("/src/shared/utils/standing-stats.ts");
  const actionAxisMod = await server.ssrLoadModule("/src/shared/utils/action-axis.ts");
  const combatSimMod = await server.ssrLoadModule("/src/shared/utils/combat/simulator.ts");
  const rulesMod = await server.ssrLoadModule("/src/shared/utils/catalogue-rules.ts");
  const relicSetsJson = JSON.parse(
    fs.readFileSync(path.resolve("src/data/relic-sets.json"), "utf8"),
  );

  const weightProfiles = [
    { "CRIT Rate": 1, "CRIT DMG": 1, "ATK%": 0.75, SPD: 0.75 },
    { "Break Effect": 1, SPD: 1, "ATK%": 0.5 },
    { "HP%": 1, "Effect RES": 0.75, SPD: 1, "DEF%": 0.5 },
    { "CRIT Rate": 1, "CRIT DMG": 1, "HP%": 1, SPD: 0.5, "Effect RES": 0.25 },
  ];
  const mainStats = ["HP", "ATK", "CRIT Rate", "CRIT DMG", "SPD", "Break Effect", "HP%", "ATK%"];

  // 1. Reroll benchmark (1,000 calls)
  const rerollStart = performance.now();
  let rerollSink = 0;
  for (let i = 0; i < 1000; i++) {
    rerollSink += rerollMod.expectedWeightedRollsAfterReroll(
      mainStats[i % mainStats.length],
      weightProfiles[i % weightProfiles.length],
    );
  }
  const rerollMs = performance.now() - rerollStart;

  // 2. Est-TBP / probabilitySubAboveScore benchmark (200 calls warm + 200 calls across scores)
  const scores = [1.5, 2.5, 3.5, 4.5, 5.5, 6.5, 7.2];
  const tbpColdStart = performance.now();
  let tbpSink = 0;
  for (let i = 0; i < 200; i++) {
    const main = mainStats[i % mainStats.length];
    const w = weightProfiles[i % weightProfiles.length];
    const s = scores[i % scores.length];
    tbpSink += estTbpMod.probabilitySubAboveScore(main, w, s);
  }
  const tbpColdMs = performance.now() - tbpColdStart;

  const tbpWarmStart = performance.now();
  let tbpWarmSink = 0;
  for (let i = 0; i < 2000; i++) {
    const main = mainStats[i % mainStats.length];
    const w = weightProfiles[i % weightProfiles.length];
    const s = scores[i % scores.length];
    tbpWarmSink += estTbpMod.probabilitySubAboveScore(main, w, s);
  }
  const tbpWarmMs = performance.now() - tbpWarmStart;

  // 3. Relic Optimizer benchmark (realistic 6-slot inventory)
  const makeSub = (key, value, count = 2, step = 2) => ({
    kind: "normal",
    key,
    value,
    count,
    step,
  });
  const slots = ["Head", "Hands", "Body", "Feet", "PlanarSphere", "LinkRope"];
  const defaultMain = {
    Head: "HP",
    Hands: "ATK",
    Body: "CRIT Rate",
    Feet: "SPD",
    PlanarSphere: "Fire DMG Boost",
    LinkRope: "ATK%",
  };
  let itemId = 1000;
  const relics = [];
  for (let sIdx = 0; sIdx < slots.length; sIdx++) {
    const slot = slots[sIdx];
    const isPlanar = sIdx >= 4;
    const sets = isPlanar ? [301, 306, 309, 314] : [101, 107, 114, 119];
    for (let k = 0; k < 28; k++) {
      const setId = sets[k % sets.length];
      relics.push({
        itemId: itemId++,
        setId,
        name: `R${itemId}`,
        setName: `S${setId}`,
        slot,
        rarity: 5,
        level: 15,
        mainStat: defaultMain[slot],
        mainStatValue:
          slot === "Head"
            ? 705.6
            : slot === "Hands"
              ? 352.8
              : slot === "Feet"
                ? 25.032
                : slot === "Body"
                  ? 32.4
                  : slot === "PlanarSphere"
                    ? 38.88
                    : 43.2,
        location: k === 0 ? "1310" : "",
        equippedCharacterId: k === 0 ? 1310 : null,
        locked: false,
        discard: false,
        substats: [
          makeSub("CRIT Rate", 2.9 + (k % 5) * 1.6, 1 + (k % 3), k % 3),
          makeSub("CRIT DMG", 5.8 + ((k * 3) % 7) * 2.1, 1 + (k % 4), (k + 1) % 4),
          makeSub("SPD", 2.0 + (k % 4) * 1.3, 1 + (k % 3), k % 2),
          makeSub(k % 2 === 0 ? "ATK%" : "Break Effect", 3.8 + (k % 6) * 2.0, 1 + (k % 2), 1),
        ],
      });
    }
  }
  const optInput = {
    context: {
      character: { characterId: 1310, name: "流萤", path: "Destruction", level: 80, ascension: 6 },
      equippedLightCone: null,
      relics,
    },
    plan: {
      characterId: 1310,
      cavernMode: "fourPiece",
      cavernSetA: 119,
      cavernSetB: null,
      planarSetId: 314,
      mainStats: {
        Body: ["CRIT Rate"],
        Feet: ["SPD"],
        PlanarSphere: ["Fire DMG Boost"],
        LinkRope: ["ATK%"],
      },
      targets: [
        { statKey: "SPD", minimum: 140, target: 154, priority: 1 },
        { statKey: "CRIT Rate", minimum: 50, target: 80, priority: 2 },
      ],
      effectiveSubstats: ["CRIT Rate", "CRIT DMG", "SPD", "ATK%"],
      substatWeights: { "CRIT Rate": 1, "CRIT DMG": 1, SPD: 1, "ATK%": 0.75 },
      note: "",
    },
    options: {
      includeEquipped: true,
      includeUnfinished: false,
      includeDiscarded: false,
      includeRelaxed: true,
    },
    characterBase: { hp: 814, attack: 523, defense: 776, speed: 104, taunt: 125 },
    lightConeBase: { hp: 1164, attack: 476, defense: 529 },
    traces: [
      { key: "SPD", value: 5 },
      { key: "ATK%", value: 0.28 },
      { key: "CRIT Rate", value: 0.12 },
    ],
    lightConeEffects: ["使装备者的击破特攻提高60%。"],
    sets: relicSetsJson.sets,
  };
  const optStart = performance.now();
  const optRes = optimizerMod.optimizeRelics(optInput);
  const optMs = performance.now() - optStart;

  // 4. Standing Stats benchmark (10,000 calls)
  const sampleRelics = slots.map((slot) => relics.find((r) => r.slot === slot));
  const standingInput = {
    characterBase: optInput.characterBase,
    lightConeBase: optInput.lightConeBase,
    relics: sampleRelics,
    traces: optInput.traces,
    setEffects: ["使装备者的攻击力提高12%。", "使装备者的速度提高6%。"],
    lightConeEffects: ["使装备者的暴击率提高18%。"],
  };
  const standingStart = performance.now();
  let standingSink = 0;
  for (let i = 0; i < 10000; i++) {
    const res = standingMod.calculateStandingStats(standingInput);
    standingSink += res[0].value;
  }
  const standingMs = performance.now() - standingStart;

  // 5. countStaticActions benchmark (100,000 calls)
  const actionStart = performance.now();
  let actionSink = 0;
  for (let i = 0; i < 100000; i++) {
    actionSink += actionAxisMod.countStaticActions({
      speed: 95 + (i % 120),
      cycles: 1 + (i % 10),
      initialAdvance: (i % 5) * 0.1,
    });
  }
  const actionMs = performance.now() - actionStart;

  // 6. Combat Monte Carlo Simulation (200 trials, 5 cycles, 4-char team)
  const makeCombatant = (
    characterId,
    name,
    element,
    path,
    atk,
    spd,
    be,
    cr,
    cd,
    maxEnergy = 120,
  ) => ({
    characterId,
    name,
    element,
    path,
    level: 80,
    eidolon: 0,
    abilityVersion: 0,
    skills: { basic: 6, skill: 10, ult: 10, talent: 10 },
    maxEnergy,
    standing: {
      level: 80,
      base: { hp: 1000, atk: 523, def: 600, speed: 104 },
      hp: 3400,
      atk,
      def: 1000,
      speed: spd,
      critRate: cr,
      critDamage: cd,
      breakEffect: be,
      effectHitRate: 0.1,
      effectRes: 0.1,
      energyRegenRate: 0,
      healingBoost: 0,
      elation: 0,
      genericDamageBoost: 0,
      elementalDamageBoost: {
        physical: 0,
        fire: 0.388,
        ice: 0,
        lightning: 0,
        wind: 0,
        quantum: 0,
        imaginary: 0,
      },
      abilityDamageBoost: {},
      breakDamageBoost: 0,
      defensePenetration: 0,
      superBreakDefensePenetration: 0,
      resistancePenetration: 0,
      vulnerability: 0,
      trueDamageModifier: 0,
      finalDamageBoost: 0,
    },
    lightCone: { templateId: 23025, name: "TestLC", superimposition: 1, path },
    sets: [
      { setId: 119, pieces: 4 },
      { setId: 314, pieces: 2 },
    ],
  });
  const team = [
    makeCombatant(1310, "流萤", "fire", "Destruction", 2600, 154, 2.4, 0.2, 0.6, 240),
    makeCombatant(1303, "阮•梅", "ice", "Harmony", 1400, 145, 1.8, 0.1, 0.5, 130),
    makeCombatant(8006, "开拓者", "imaginary", "Harmony", 1500, 148, 2.1, 0.1, 0.5, 140),
    makeCombatant(1301, "加拉赫", "fire", "Abundance", 1300, 160, 1.5, 0.1, 0.5, 110),
  ];
  const mcStart = performance.now();
  const mcRes = combatSimMod.runMonteCarloSimulation(
    team,
    { cycles: 5, enemy: combatSimMod.DEFAULT_ENEMY_PRESET, seed: 42 },
    200,
    false,
  );
  const mcMs = performance.now() - mcStart;

  // 7. Catalogue Rule Expression Evaluation (50,000 calls)
  const expr = {
    kind: "if",
    condition: {
      kind: "boolean",
      op: "and",
      operands: [
        {
          kind: "compare",
          op: "gte",
          left: { kind: "context", key: "spd" },
          right: { kind: "literal", value: 134 },
        },
        {
          kind: "compare",
          op: "gt",
          left: { kind: "param", key: "bonus" },
          right: { kind: "literal", value: 0 },
        },
      ],
    },
    then: {
      kind: "clamp",
      value: {
        kind: "arithmetic",
        op: "multiply",
        left: { kind: "context", key: "ehr" },
        right: { kind: "param", key: "ratio" },
      },
      min: { kind: "literal", value: 0 },
      max: { kind: "literal", value: 0.25 },
    },
    else: { kind: "literal", value: 0 },
  };
  const exprCtx = { parameters: { bonus: 0.12, ratio: 0.25 }, values: { spd: 145, ehr: 0.8 } };
  const ruleStart = performance.now();
  let ruleSink = 0;
  for (let i = 0; i < 50000; i++) {
    ruleSink += Number(rulesMod.evaluateExpression(expr, exprCtx) ?? 0);
  }
  const ruleMs = performance.now() - ruleStart;

  const result = {
    label,
    timestamp: new Date().toISOString(),
    metrics: {
      reroll_1000_ms: Number(rerollMs.toFixed(3)),
      estTbp_cold_200_ms: Number(tbpColdMs.toFixed(3)),
      estTbp_warm_2000_ms: Number(tbpWarmMs.toFixed(3)),
      optimizer_ms: Number(optMs.toFixed(3)),
      standingStats_10000_ms: Number(standingMs.toFixed(3)),
      actionAxis_100000_ms: Number(actionMs.toFixed(3)),
      combatMC_200_ms: Number(mcMs.toFixed(3)),
      ruleExpr_50000_ms: Number(ruleMs.toFixed(3)),
    },
    checksums: {
      reroll: Number(rerollSink.toFixed(6)),
      tbpCold: Number(tbpSink.toFixed(6)),
      tbpWarm: Number(tbpWarmSink.toFixed(6)),
      optStrictTop: optRes.strict.builds[0]?.weightedRolls
        ? Number(optRes.strict.builds[0].weightedRolls.toFixed(6))
        : null,
      optStrictCount: optRes.strict.builds.length,
      optRelaxedTop: optRes.relaxed?.builds[0]?.weightedRolls
        ? Number(optRes.relaxed.builds[0].weightedRolls.toFixed(6))
        : null,
      optStrictEvaluated: optRes.strict.diagnostics.evaluatedBuilds,
      optRelaxedEvaluated: optRes.relaxed?.diagnostics.evaluatedBuilds ?? 0,
      standing: Number(standingSink.toFixed(6)),
      action: actionSink,
      combatMean: Number(mcRes.meanDamage.toFixed(2)),
      combatCombo: Number(mcRes.comboDamage.toFixed(2)),
      combatP10: Number(mcRes.p10Damage.toFixed(2)),
      combatP90: Number(mcRes.p90Damage.toFixed(2)),
      rule: Number(ruleSink.toFixed(6)),
    },
  };

  console.log(JSON.stringify(result, null, 2));
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
  }
} finally {
  await server.close();
}
