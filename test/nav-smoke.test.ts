import { describe, expect, it } from "vitest";
import { deriveNavigationSmokeVerdict } from "../src/run/nav-smoke.ts";

const base = {
  startUrl: "https://book.douban.com/",
  finalUrl: "https://book.douban.com/",
  routeChanges: 0,
  observedChanges: [],
  timedOut: false,
  browserLaunchErrors: 0,
};

describe("deriveNavigationSmokeVerdict", () => {
  it("passes when the route moved without being blocked", () => {
    const verdict = deriveNavigationSmokeVerdict({
      ...base,
      finalUrl: "https://search.douban.com/book/subject_search?search_text=鲁迅",
    });
    expect(verdict.achieved).toBe(true);
    expect(verdict.reasons[0]).toContain("book.douban.com");
  });

  it("passes on a same-route content change", () => {
    const verdict = deriveNavigationSmokeVerdict({
      ...base,
      observedChanges: [{ step: 1, action: "click", text_before: "列表 1", text_after: "列表 2" }],
    });
    expect(verdict.achieved).toBe(true);
  });

  it("fails when neither route nor content changed", () => {
    const verdict = deriveNavigationSmokeVerdict({ ...base });
    expect(verdict.achieved).toBe(false);
    expect(verdict.reasons[0]).toContain("均未发生变化");
  });

  it("fails when the run was blocked even if the route moved", () => {
    const moved = { ...base, finalUrl: "https://search.douban.com/book/subject_search" };
    expect(deriveNavigationSmokeVerdict({ ...moved, budgetExceeded: "max_steps" }).achieved).toBe(false);
    expect(deriveNavigationSmokeVerdict({ ...moved, timedOut: true }).achieved).toBe(false);
    expect(deriveNavigationSmokeVerdict({ ...moved, browserLaunchErrors: 1 }).achieved).toBe(false);
  });
});
