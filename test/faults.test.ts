import { afterEach, describe, expect, it } from "vitest";
import { FaultRuleSchema, faultRuleId, FaultsSchema, resolveFaults } from "../src/faults/schema.ts";
import { faultReport, globToRegExp, setFaultRules } from "../src/faults/route.ts";
import { ScenarioSchema } from "../src/persona/schema.ts";

afterEach(() => setFaultRules([]));

describe("fault glob", () => {
  it("matches the full URL, so a bare path pattern still works", () => {
    expect(globToRegExp("**/api/orders").test("http://127.0.0.1:4871/api/orders")).toBe(true);
    expect(globToRegExp("**/api/orders").test("http://127.0.0.1:4871/api/orders/1")).toBe(false);
  });

  it("keeps a single star inside one path segment", () => {
    const pattern = globToRegExp("http://x/api/*");
    expect(pattern.test("http://x/api/orders")).toBe(true);
    // A star that crossed separators would make `api/*` swallow unrelated endpoints silently.
    expect(pattern.test("http://x/api/orders/1")).toBe(false);
  });

  it("lets a double star cross separators", () => {
    expect(globToRegExp("http://x/api/**").test("http://x/api/orders/1/items")).toBe(true);
  });

  it("treats ? as one character", () => {
    const pattern = globToRegExp("http://x/v?/health");
    expect(pattern.test("http://x/v1/health")).toBe(true);
    expect(pattern.test("http://x/v12/health")).toBe(false);
  });

  it("escapes regex metacharacters in the pattern", () => {
    // `+` in a URL must be literal; otherwise `a+b` would also match `aab`.
    const pattern = globToRegExp("http://x/a+b");
    expect(pattern.test("http://x/a+b")).toBe(true);
    expect(pattern.test("http://x/aab")).toBe(false);
  });

  it("is case-insensitive so host casing does not silently disable a rule", () => {
    expect(globToRegExp("http://X/Api").test("http://x/api")).toBe(true);
  });
});

describe("fault rules", () => {
  it("requires a delay value when the action is delay", () => {
    const parsed = FaultRuleSchema.safeParse({ match: "**/api/*", action: "delay" });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.path).toEqual(["delay_ms"]);
  });

  it("requires a status when the action is status", () => {
    const parsed = FaultRuleSchema.safeParse({ match: "**/api/*", action: "status" });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.path).toEqual(["status"]);
  });

  it("rejects a status on an abort rule instead of ignoring it", () => {
    const parsed = FaultRuleSchema.safeParse({ match: "**/api/*", action: "abort", status: 500 });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.path).toEqual(["action"]);
  });

  it("rejects a body that would never be used", () => {
    const parsed = FaultRuleSchema.safeParse({ match: "**/api/*", action: "delay", delay_ms: 100, body: "{}" });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues[0]!.path).toEqual(["body"]);
  });

  it("accepts a status fault with a custom body and a hit limit", () => {
    const parsed = FaultRuleSchema.safeParse({
      id: "orders-500",
      match: "**/api/orders",
      method: "POST",
      action: "status",
      status: 500,
      body: JSON.stringify({ error: "boom" }),
      times: 1,
    });
    expect(parsed.success).toBe(true);
    expect(faultRuleId(parsed.data!)).toBe("orders-500");
  });

  it("derives a stable id when none is given", () => {
    const rule = FaultRuleSchema.parse({ match: "**/api/*", action: "offline" });
    expect(faultRuleId(rule)).toBe("offline:**/api/*");
  });
});

describe("fault report", () => {
  it("is null when nothing was declared, so run.json does not claim an injection", () => {
    expect(faultReport()).toBeNull();
  });

  it("reports every declared rule as unmatched until it fires", () => {
    setFaultRules(FaultsSchema.parse([
      { id: "slow-orders", match: "**/api/orders", action: "delay", delay_ms: 1200 },
      { id: "orders-500", match: "**/api/orders", method: "POST", action: "status", status: 500 },
    ]));
    const report = faultReport()!;
    expect(report.declared).toHaveLength(2);
    expect(report.hits).toEqual([]);
    // A rule that never fired is the difference between "we injected a 500" and "we declared one".
    expect(report.unmatched).toEqual(["slow-orders", "orders-500"]);
  });

  it("keeps the method and hit limit visible, since they decide whether a rule can ever fire", () => {
    setFaultRules(FaultsSchema.parse([{ id: "once", match: "**/api/*", method: "POST", action: "status", status: 503, times: 1 }]));
    expect(faultReport()!.declared[0]).toEqual({ rule: "once", action: "status", match: "**/api/*", method: "POST", times: 1 });
  });
});

describe("fault scenario wiring", () => {
  const base = {
    id: "s",
    app: "a",
    feature: "f",
    platform: "web" as const,
    mode: "explore" as const,
    persona_refs: ["p1"],
    seed: 1,
    goal: "g",
    action_mode: "physical" as const,
    expect: [{ type: "web_text" as const, matches: "ok" }],
  };

  it("rejects faults on a desktop scenario, where no route can be intercepted", () => {
    const parsed = ScenarioSchema.safeParse({
      ...base,
      platform: "desktop",
      faults: [{ match: "**/api/*", action: "status", status: 500 }],
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error!.issues.some((issue) => issue.path.includes("faults"))).toBe(true);
  });

  it("rejects faults on an API scenario: no page requests exist to intercept", () => {
    const parsed = ScenarioSchema.safeParse({
      ...base,
      expect: [],
      api: [{ id: "x", method: "GET", url: "/api/health", expect_status: [200] }],
      faults: [{ match: "**/api/*", action: "status", status: 500 }],
    });
    expect(parsed.success).toBe(false);
  });

  it("accepts faults on a web scenario and defaults to none", () => {
    expect(ScenarioSchema.parse(base).faults).toEqual([]);
    const parsed = ScenarioSchema.parse({
      ...base,
      faults: [{ match: "**/api/orders", method: "POST", action: "status", status: 500 }],
    });
    expect(parsed.faults).toHaveLength(1);
  });

  it("resolves nothing for desktop even if a rule slipped past the schema", () => {
    const rule = FaultRuleSchema.parse({ match: "**/api/*", action: "abort" });
    expect(resolveFaults({ faults: [rule], platform: "desktop" }, "desktop")).toEqual([]);
    expect(resolveFaults({ faults: [rule], platform: "web" }, "web")).toHaveLength(1);
  });
});
