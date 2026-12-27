import { readOnlyViewKey } from "@/shared/contracts/view-mode";
import { mobileViewKey } from "@/shared/contracts/mobile-view";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import BuildDashboard from "@/features/build-planner/BuildDashboard.vue";
import { runtimeContextKey } from "@/shared/contracts/runtime";
import type { BuildDashboardEntry } from "@/types";

const { dashboard, reorderDashboard, setDashboardPinned } = vi.hoisted(() => ({
  dashboard: vi.fn(),
  reorderDashboard: vi.fn(),
  setDashboardPinned: vi.fn(),
}));

vi.mock("@/shared/api/build-plan", () => ({
  buildPlanApi: {
    dashboard,
    reorderDashboard,
    setDashboardPinned,
    exportExcel: vi.fn(),
    importExcel: vi.fn(),
  },
}));

const entry: BuildDashboardEntry = {
  plan: {
    characterId: 1005,
    cavernMode: "fourPiece",
    cavernSetA: 101,
    cavernSetB: null,
    planarSetId: 301,
    mainStats: {},
    targets: [{ statKey: "攻击力", target: 2000, minimum: 1800, priority: 1 }],
    effectiveSubstats: ["攻击力"],
    note: "",
    substatWeights: {},
    minPotentialPct: 40,
    spdTarget: 0,
  },
  character: {
    characterId: 1005,
    name: "卡芙卡",
    level: 80,
    ascension: 6,
    equippedLightCone: { templateId: 23000, level: 80, ascension: 6, superimposition: 1 },
    equippedRelics: [],
  },
  displayOrder: 0,
  pinned: false,
};

describe("BuildDashboard", () => {
  afterEach(() => vi.clearAllMocks());

  it("shows Aha's speed progress with the reviewed planar two-piece bonus", async () => {
    dashboard.mockResolvedValue([
      {
        ...entry,
        plan: {
          ...entry.plan,
          characterId: 1511,
          planarSetId: 329,
          targets: [{ statKey: "SPD", target: 104, minimum: 100, priority: 1 }],
        },
        character: {
          ...entry.character,
          characterId: 1511,
          name: "星神★阿哈",
          equippedLightCone: { templateId: 21064, level: 80, ascension: 6, superimposition: 1 },
          equippedRelics: [
            { setId: 329, slot: "PlanarSphere", mainStat: "HP%", mainStatValue: 0.432 },
            { setId: 329, slot: "LinkRope", mainStat: "ATK%", mainStatValue: 0.432 },
          ],
        },
      },
    ]);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: { [runtimeContextKey as symbol]: { notice: ref("") } },
        stubs: { InputText: true, Select: true },
      },
    });
    await flushPromises();

    expect(wrapper.find(".build-standing-warnings").exists()).toBe(false);
    const card = wrapper.get('.build-progress-row[data-character-id="1511"]');
    expect(card.text()).toContain("星神★阿哈");
    expect(card.get(".target-progress-label").text()).toContain("104 / 104");
    expect(card.get(".target-progress-row small").text()).toBe("达标");
    wrapper.unmount();
  });

  it("opens mobile graduation evidence from the card in a bottom drawer without an accordion", async () => {
    dashboard.mockResolvedValue([entry]);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: {
          [mobileViewKey as symbol]: true,
          [readOnlyViewKey as symbol]: true,
          [runtimeContextKey as symbol]: { notice: ref("") },
        },
        stubs: {
          InputText: true,
          Select: true,
          Drawer: {
            name: "Drawer",
            props: ["visible", "position"],
            emits: ["update:visible"],
            template:
              '<section v-if="visible" class="drawer-stub" :data-position="position"><header><slot name="header" /></header><slot /></section>',
          },
        },
      },
    });
    await flushPromises();
    expect(wrapper.find(".mobile-disclosure").exists()).toBe(false);
    expect(wrapper.find(".build-card-body").exists()).toBe(false);
    const card = wrapper.get(".build-progress-row");
    expect(card.attributes("role")).toBe("button");
    for (const action of ["click", "keydown.enter", "keydown.space"]) {
      await card.trigger(action);
      expect(card.attributes("aria-expanded")).toBe("true");
      expect(wrapper.get(".drawer-stub").attributes("data-position")).toBe("bottom");
      expect(wrapper.get(".equipped-light-cone").text()).toContain("银河铁道之夜");
      expect(wrapper.find(".quality-section").exists()).toBe(true);
      expect(wrapper.find(".affix-section").exists()).toBe(true);
      expect(wrapper.find(".relic-potential-radar").exists()).toBe(true);
      await wrapper.findComponent({ name: "Drawer" }).vm.$emit("update:visible", false);
      await flushPromises();
      expect(wrapper.find(".drawer-stub").exists()).toBe(false);
      expect(card.attributes("aria-expanded")).toBe("false");
    }
    expect(wrapper.emitted("editBuild")).toBeUndefined();
    expect(reorderDashboard).not.toHaveBeenCalled();
    expect(setDashboardPinned).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("opens the selected character's target editor from the dashboard", async () => {
    dashboard.mockResolvedValue([entry]);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: {
          [runtimeContextKey as symbol]: {
            notice: ref(""),
          },
        },
        stubs: { InputText: true, Select: true },
      },
    });

    await flushPromises();
    await wrapper.get(".build-target-edit").trigger("click");

    expect(wrapper.get(".build-target-edit").text()).toContain("编辑目标");
    expect(wrapper.get(".build-drag-handle").attributes("disabled")).toBeUndefined();
    expect(wrapper.get(".equipped-light-cone").text()).toContain("银河铁道之夜");
    expect(wrapper.get(".equipped-light-cone").text()).toContain("叠影");
    expect(wrapper.get(".equipped-light-cone").text()).toContain("1");
    expect(wrapper.get(".recommended-set-status").text()).toBe("×");
    expect(wrapper.get(".relic-potential-radar").attributes("aria-label")).toContain(
      "六件词条潜力",
    );
    expect(wrapper.get(".quality-section").text()).toContain("主属性");
    expect(wrapper.emitted("editBuild")).toEqual([[1005]]);
  });

  it("shows hover tips for main-stat and quality-pass metrics", async () => {
    dashboard.mockResolvedValue([entry]);
    const wrapper = mount(BuildDashboard, {
      attachTo: document.body,
      global: {
        provide: {
          [runtimeContextKey as symbol]: {
            notice: ref(""),
          },
        },
        stubs: { InputText: true, Select: true },
      },
    });

    await flushPromises();

    const hosts = wrapper.findAll(".quality-section .build-hover-tip-host");
    expect(hosts).toHaveLength(2);

    await hosts[0]!.trigger("mouseenter");
    const mainTip = document.querySelector(".build-hover-tip");
    expect(mainTip?.textContent).toContain("主属性");
    expect(mainTip?.textContent).toContain("各部位允许主词条");

    await hosts[0]!.trigger("mouseleave");
    expect(document.querySelector(".build-hover-tip")).toBeNull();

    await hosts[1]!.trigger("mouseenter");
    const passTip = document.querySelector(".build-hover-tip");
    expect(passTip?.textContent).toContain("及格件数");
    expect(passTip?.textContent).toContain("质量门槛");
    expect(passTip?.textContent).toContain("40%");

    await hosts[1]!.trigger("mouseleave");
    expect(document.querySelector(".build-hover-tip")).toBeNull();

    const radarTipHost = wrapper.get(".radar-section .build-hover-tip-host");
    await radarTipHost.trigger("mouseenter");
    const radarTip = document.querySelector(".build-hover-tip");
    expect(radarTip?.textContent).toContain("六件词条潜力拆解");
    expect(radarTip?.textContent).toContain("权重");

    expect(wrapper.find(".build-card-suggestions").exists()).toBe(true);
    expect(wrapper.get(".build-card-suggestions").text()).toContain("提升建议");

    wrapper.unmount();
  });

  it("marks every target set as matched when its required pieces are equipped", async () => {
    dashboard.mockResolvedValue([
      {
        ...entry,
        character: {
          ...entry.character,
          equippedRelics: [
            ...Array.from({ length: 4 }, () => ({
              setId: 101,
              mainStat: "HP",
              mainStatValue: 0,
              substats: [],
            })),
            ...Array.from({ length: 2 }, () => ({
              setId: 301,
              mainStat: "HP",
              mainStatValue: 0,
              substats: [],
            })),
          ],
        },
      },
    ]);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: { [runtimeContextKey as symbol]: { notice: ref("") } },
        stubs: { InputText: true, Select: true },
      },
    });

    await flushPromises();

    expect(wrapper.findAll(".recommended-set-status.matched")).toHaveLength(2);
    expect(wrapper.findAll(".recommended-set-status").every((item) => item.text() === "✓")).toBe(
      true,
    );
  });

  it("toggles the selected character pin state", async () => {
    dashboard.mockResolvedValueOnce([entry]).mockResolvedValueOnce([{ ...entry, pinned: true }]);
    setDashboardPinned.mockResolvedValue(undefined);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: { [runtimeContextKey as symbol]: { notice: ref("") } },
        stubs: { InputText: true, Select: true },
      },
    });

    await flushPromises();
    await wrapper.get(".build-pin-inline").trigger("click");
    await flushPromises();

    expect(setDashboardPinned).toHaveBeenCalledWith(1005, true);
    expect(wrapper.get(".build-pin-inline").attributes("aria-pressed")).toBe("true");
  });

  it("hides the note container without a note and renders it inline when present", async () => {
    dashboard.mockResolvedValueOnce([entry]).mockResolvedValueOnce([
      {
        ...entry,
        plan: { ...entry.plan, note: "  优先补速度，暴伤次之  " },
      },
    ]);
    const wrapper = mount(BuildDashboard, {
      attachTo: document.body,
      global: {
        provide: { [runtimeContextKey as symbol]: { notice: ref("") } },
        stubs: { InputText: true, Select: true },
      },
    });

    await flushPromises();
    expect(wrapper.find(".build-card-note").exists()).toBe(false);

    await (wrapper.vm as { reload: () => Promise<void> }).reload();
    await flushPromises();

    const note = wrapper.get(".build-card-note");
    expect(note.exists()).toBe(true);
    expect(note.attributes("title")).toBe("优先补速度，暴伤次之");
    expect(note.get(".build-card-note-text").text()).toBe("优先补速度，暴伤次之");

    wrapper.unmount();
  });

  it("shows single-character expected damage strip and emits openCombatSim on click", async () => {
    dashboard.mockResolvedValue([entry]);
    const wrapper = mount(BuildDashboard, {
      global: {
        provide: { [runtimeContextKey as symbol]: { notice: ref("") } },
        stubs: { InputText: true, Select: true },
      },
    });
    await flushPromises();
    const strip = wrapper.find(".build-card-combat-strip");
    expect(strip.exists()).toBe(true);
    expect(strip.text()).toContain("预期伤害");
    expect(strip.text()).toContain("5轮单人预期");
    await strip.get(".build-combat-open-btn").trigger("click");
    const emitted = wrapper.emitted("openCombatSim");
    expect(emitted).toHaveLength(1);
    expect((emitted![0]![0] as { characterId: number }).characterId).toBe(1005);
    wrapper.unmount();
  });
});

it("shows graduation evidence without mutation controls in a read-only viewer", async () => {
  dashboard.mockResolvedValue([entry]);
  const wrapper = mount(BuildDashboard, {
    global: {
      provide: {
        [readOnlyViewKey as symbol]: true,
        [runtimeContextKey as symbol]: { notice: ref("") },
      },
      stubs: { InputText: true, Select: true },
    },
  });
  await flushPromises();
  expect(wrapper.find(".build-target-edit").exists()).toBe(false);
  expect(wrapper.find(".build-plan-transfer-actions").exists()).toBe(false);
  expect(wrapper.find(".build-drag-handle").exists()).toBe(false);
  expect(wrapper.find(".build-pin-inline").exists()).toBe(false);
  expect(wrapper.get(".equipped-light-cone").text()).toContain("银河铁道之夜");
  expect(reorderDashboard).not.toHaveBeenCalled();
  wrapper.unmount();
});
