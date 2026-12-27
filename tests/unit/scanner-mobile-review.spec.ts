import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import ScannerFilterButton from "@/features/relic-scanner/ScannerFilterButton.vue";
import MainStatReviewCards from "@/features/relic-scanner/MainStatReviewCards.vue";
import { emptyScanReviewFilters } from "@/features/relic-scanner/scan-review";

const drawer = {
  props: { visible: Boolean, position: String, blockScroll: Boolean },
  template:
    '<div v-if="visible" role="dialog"><slot name="header"/><slot/><slot name="footer"/></div>',
};

describe("mobile scan review", () => {
  it("stages all filters, discards closed drafts, and applies/reset only on view results", async () => {
    const wrapper = mount(ScannerFilterButton, {
      props: {
        filters: emptyScanReviewFilters(),
        total: 8,
        cavernCount: 5,
        planarCount: 3,
        disabled: false,
      },
      global: { stubs: { Drawer: drawer } },
    });
    const open = () => wrapper.get(".scanner-filter-button").trigger("click");
    await open();
    expect(wrapper.getComponent(drawer).props()).toMatchObject({
      position: "bottom",
      blockScroll: true,
    });
    await wrapper.get('input[type="search"]').setValue("猎人");
    await wrapper
      .findAll(".scanner-filter-options button")
      .find((b) => b.text().includes("位面饰品"))!
      .trigger("click");
    expect(wrapper.emitted("apply")).toBeUndefined();
    await wrapper.getComponent(drawer).vm.$emit("update:visible", false);
    await open();
    expect(wrapper.get("input").element.value).toBe("");
    await wrapper.get("input").setValue("  猎人  ");
    await wrapper
      .findAll(".scanner-filter-options button")
      .find((b) => b.text() === "躯干")!
      .trigger("click");
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("apply")?.[0]).toEqual([
      { category: "all", slot: "Body", search: "猎人" },
    ]);
    await wrapper.setProps({ filters: { category: "all", slot: "Body", search: "猎人" } });
    expect(wrapper.get(".scanner-filter-button").attributes("aria-label")).toContain("2 项");
    await open();
    await wrapper.get('.scanner-filter-actions button[type="button"]').trigger("click");
    expect(wrapper.emitted("apply")).toHaveLength(1);
    await wrapper.get("form").trigger("submit");
    expect(wrapper.emitted("apply")?.[1]).toEqual([emptyScanReviewFilters()]);
  });

  it("preserves every set, part, stat, and count in list layout and updates when filtered", async () => {
    const groups = [
      {
        setId: 101,
        setName: "猎人",
        groupTotal: 3,
        isPlanar: false,
        parts: [
          {
            slot: "Body",
            stats: [
              { mainStat: "DEF%", count: 2 },
              { mainStat: "HP%", count: 1 },
            ],
          },
        ],
      },
      {
        setId: 301,
        setName: "位面套装",
        groupTotal: 1,
        isPlanar: true,
        parts: [{ slot: "LinkRope", stats: [{ mainStat: "ATK%", count: 1 }] }],
      },
    ];
    const wrapper = mount(MainStatReviewCards, { props: { groups } });
    expect(wrapper.findAll(".scanner-review-card")).toHaveLength(2);
    expect(wrapper.text()).toContain("猎人");
    expect(wrapper.text()).toContain("隧洞遗器 · 4件套");
    expect(wrapper.text()).toContain("位面套装");
    expect(wrapper.text()).toContain("位面饰品 · 2件套");
    expect(wrapper.text()).toContain("防御百分比");
    expect(wrapper.text()).toContain("生命百分比");
    expect(wrapper.text()).toContain("连结绳");
    expect(wrapper.text()).toContain("攻击百分比");
    expect(wrapper.findAll(".scanner-review-card")[0]!.attributes("aria-label")).toBe(
      "猎人，共 3 件待复核",
    );
    await wrapper.setProps({ groups: [groups[0]!] });
    expect(wrapper.findAll(".scanner-review-card")).toHaveLength(1);
    expect(wrapper.text()).not.toContain("位面套装");
    wrapper.unmount();
  });
});
