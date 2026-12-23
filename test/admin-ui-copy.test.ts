import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const APP = path.resolve("src/admin/public/app.js");

/**
 * Copy/ordering regressions are invisible to type checks and unit tests. These assertions
 * protect the three confusions found in a hands-on review: indistinguishable repeat rows,
 * "why did it fail" below a timing table, and a κ that was simultaneously "unquotable" and
 * printed as a certificate.
 */
describe("run detail and judge copy", () => {
  it("labels repeat trials in the run list", async () => {
    const app = await readFile(APP, "utf8");
    expect(app).toContain("r${run.repeat_index || 1}/${run.repeat_total}");
  });

  it("puts the verdict before the tool timing table", async () => {
    const app = await readFile(APP, "utf8");
    const start = app.indexOf("function runDetailHtml");
    const verdict = app.indexOf("${verdictSection}", start);
    const timing = app.indexOf("工具耗时分解", start);
    expect(verdict).toBeGreaterThan(start);
    expect(timing).toBeGreaterThan(verdict);
  });

  it("explains terminal states and judge states on hover", async () => {
    const app = await readFile(APP, "utf8");
    expect(app).toContain("OUTCOME_HELP");
    expect(app).toContain("false_success: \"agent 自称成功");
    expect(app).toContain("纯硬断言场景不会调用 judge");
  });

  it("marks an under-sampled κ as unquotable instead of contradicting itself", async () => {
    const app = await readFile(APP, "utf8");
    expect(app).toContain("样本不足，仅供定位");
    expect(app).toContain("不构成判定合格的证据");
    // The old banner said "误报率与漏报率都还没有数字" while the panel printed both.
    expect(app).not.toContain("误报率与漏报率都还没有数字");
  });
});

/** Settings fields once sat flush against the card border (left=1px) while titles had 18px. */
describe("settings card layout", () => {
  it("wraps every settings card's form content in card-body so fields align with the title", async () => {
    const app = await readFile(APP, "utf8");
    const start = app.indexOf("async function renderSettings()");
    const end = app.indexOf("function openModelModal", start);
    const block = app.slice(start, end);
    // Each card-head must be followed by a card-body (tables use table-wrap, which has its own padding).
    const heads = block.match(/class="card-head"/g) ?? [];
    const bodies = block.match(/class="card-body"/g) ?? [];
    expect(heads.length).toBe(3);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    // The gateway and limits forms must not be direct children of .card — no bare form-grid right after a card-head.
    expect(block).not.toMatch(/<\/div>\n\s*<div class="form-grid">/);
  });
});

describe("run list attribution banner", () => {
  it("separates product failures from runs that never reached the product", async () => {
    const app = await readFile(APP, "utf8");
    const start = app.indexOf("function attributionBanner");
    const end = app.indexOf("function runStateBar", start) > start
      ? app.indexOf("function runStateBar", start)
      : app.indexOf("function safetySection", start);
    const block = app.slice(start, end > start ? end : start + 1200);
    expect(block).toContain("非达成 ≠ 产品失败");
    expect(block).toContain("不计入产品失败率");
    expect(block).toContain("只看产品缺陷");
    expect(block).toContain("只看工具侧·需复跑");
    // Must be driven by the attribution facet, not hardcoded counts.
    expect(block).toContain("facets?.attributions");
  });

  it("wires the banner shortcut into the click dispatcher", async () => {
    const app = await readFile(APP, "utf8");
    expect(app).toContain('action === "filter-attribution"');
    expect(app).toContain('${attributionBanner(data)}');
  });
});
