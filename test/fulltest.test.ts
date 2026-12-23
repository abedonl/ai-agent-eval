import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadScenario } from "../src/config/load.ts";
import { buildCustomScenario, scenarioYaml, ScenarioInputError } from "../src/scenarios/custom.ts";
import { buildDiscoverArgs, buildJobArgs, JobArgError } from "../src/admin/job-args.ts";

const NOW = new Date("2026-11-27T12:00:00.000Z");

describe("generic scenario library", () => {
  it("ships a generic full-suite scenario that loads through the normal path", async () => {
    const scenario = await loadScenario("full-suite");
    expect(scenario.app).toBe("*");
    expect(scenario.mode).toBe("full");
    expect(scenario.goal.length).toBeGreaterThan(8);
  });

  it("creates a case scenario without binding it to a target", () => {
    const scenario = buildCustomScenario({ goal: "登录并确认进入主界面与退出入口", name: "Login Check" }, NOW);
    expect(scenario.id).toBe("login-check");
    expect(scenario.app).toBe("*");
    expect(scenario.mode).toBe("explore");
    expect(scenario.oracle).toBe("goal_judge");
    expect(scenario.goal_judge.enabled).toBe(true);
    expect(scenarioYaml(scenario)).toContain("mode: explore");
  });

  it("creates a full-suite scenario of the same shape as the built-in one", () => {
    const scenario = buildCustomScenario({
      kind: "full",
      platform: "desktop",
      goal: "遍历窗口里的全部功能，生成覆盖树状图并标出失败项",
    }, NOW);
    expect(scenario.mode).toBe("full");
    expect(scenario.platform).toBe("desktop");
    expect(scenario.app).toBe("*");
    expect(scenario.id).toMatch(/^case-/);
  });

  it("defaults a custom scenario to generic so every target can select it", () => {
    const created = buildCustomScenario({ goal: "登录后确认主界面可见" }, NOW);
    expect(created.app).toBe("*");
    expect(created.tags).toContain("generic");
    expect(created.tags).not.toContain("bound");
  });

  it("binds a custom scenario to one target only when asked", () => {
    const bound = buildCustomScenario({
      goal: "在 rag-web 登录页确认退出入口可见",
      app: "rag-web",
      name: "Rag Logout",
    }, NOW);
    expect(bound.app).toBe("rag-web");
    expect(bound.tags).toContain("bound");
    expect(bound.tags).not.toContain("generic");
    expect(scenarioYaml(bound)).toContain("app: rag-web");

    const generic = buildCustomScenario({ goal: "登录后确认主界面可见", app: "*" }, NOW);
    expect(generic.app).toBe("*");
    expect(generic.tags).toContain("generic");
    expect(() => buildCustomScenario({ goal: "登录后确认主界面可见", app: "../etc" })).toThrow(ScenarioInputError);
  });

  it("rejects unusable input before it can reach the filesystem", () => {
    expect(() => buildCustomScenario({ goal: "短" })).toThrow(ScenarioInputError);
    expect(() => buildCustomScenario({ goal: "登录并确认进入主界面", kind: "other" })).toThrow(/只能是 case 或 full/);
    expect(() => buildCustomScenario({ goal: "登录并确认进入主界面", platform: "mobile" })).toThrow(/平台/);
    expect(() => buildCustomScenario({ goal: "登录并确认进入主界面", name: "x".repeat(65) })).toThrow(/64/);
  });
});

describe("console job routing", () => {
  const full = { id: "full-suite", app: "*", mode: "full" };
  const generic = { id: "login-check", app: "*", mode: "explore" };
  const bound = { id: "rag-web-login", app: "rag-web", mode: "explore" };

  it("routes a full scenario to the autonomous pipeline with a target", () => {
    expect(buildJobArgs({ scenario: full, app: "rag-web" })).toEqual({
      command: "fulltest",
      args: ["--scenario", "full-suite", "--app", "rag-web"],
    });
  });

  it("requires a target for full and generic scenarios", () => {
    expect(() => buildJobArgs({ scenario: full })).toThrow(JobArgError);
    expect(() => buildJobArgs({ scenario: generic })).toThrow(/通用场景需要选择测试对象/);
  });

  it("runs one case attempt with the chosen target and optional seed", () => {
    expect(buildJobArgs({ scenario: generic, app: "demo-desktop", seed: 20261125 })).toEqual({
      command: "run",
      args: ["--scenario", "login-check", "--app", "demo-desktop", "--repeat", "1", "--seed", "20261125"],
    });
  });

  it("allows a bound scenario to be reused on another target", () => {
    expect(buildJobArgs({ scenario: bound, app: "other-web" }).args).toContain("other-web");
    expect(buildJobArgs({ scenario: bound }).args).not.toContain("--app");
  });

  it("passes --headed only when the operator asked for a visible window", () => {
    expect(buildJobArgs({ scenario: generic, app: "demo-desktop", headed: true }).args)
      .toContain("--headed");
    expect(buildJobArgs({ scenario: generic, app: "demo-desktop" }).args)
      .not.toContain("--headed");
    expect(buildJobArgs({ scenario: full, app: "rag-web", headed: true }).args)
      .toContain("--headed");
  });

  it("refuses to launch a web scenario on a desktop target", () => {
    const web = { ...generic, platform: "web" };
    expect(() => buildJobArgs({ scenario: web, app: "demo-desktop", targetPlatform: "desktop" }))
      .toThrow(/场景平台.*测试对象平台/);
    expect(buildJobArgs({ scenario: web, app: "rag-web", targetPlatform: "web" }).command).toBe("run");
  });
});

describe("smart target discovery", () => {
  it("turns a pasted URL into a discover run with bounded scanning", () => {
    const built = buildDiscoverArgs({ url: " https://example.com/ ", maxSurfaces: 8, budgetMs: 60_000 });
    expect(built.command).toBe("discover");
    expect(built.args).toEqual(["--url", "https://example.com/", "--max-surfaces", "8", "--budget-ms", "60000"]);
    expect(buildDiscoverArgs({ url: "https://example.com/", run: true }).args).toContain("--run");
  });

  it("requires an absolute exe path and a window title for desktop targets", () => {
    expect(() => buildDiscoverArgs({ executable: "MyApp.exe", windowTitle: "My App" })).toThrow(JobArgError);
    expect(buildDiscoverArgs({ executable: path.resolve("MyApp.exe"), windowTitle: "My App" }).args)
      .toEqual(["--exe", path.resolve("MyApp.exe"), "--window", "My App"]);
  });

  it("rejects empty pointers, mixed platforms and unsafe schemes", () => {
    expect(() => buildDiscoverArgs({})).toThrow(/URL|路径/);
    expect(() => buildDiscoverArgs({ url: "https://a.test", executable: path.resolve("a.exe"), windowTitle: "A" }))
      .toThrow(/只能填一个/);
    expect(() => buildDiscoverArgs({ url: "file:///etc/passwd" })).toThrow(/http/);
    expect(() => buildDiscoverArgs({ url: "https://a.test", budgetMs: 9_000 })).toThrow(/预算/);
  });
});
