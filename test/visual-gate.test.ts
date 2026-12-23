import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { encodePng, type RasterImage } from "../src/visual/png.ts";
import { VisualConfigSchema, VisualShotSchema } from "../src/visual/schema.ts";
import { gateReport, runVisual, type VisualDeps, type VisualShotResult } from "../src/visual/run.ts";
import { writeBaseline, type BaselineMeta } from "../src/visual/store.ts";

/**
 * Visual gate (P1-2 后半): turning a pixel diff into a release blocker.
 *
 * The default is deliberately "evidence only". The tests below exist because the two ways this
 * goes wrong are both silent: gating on `new` fails every scenario the day its baseline is first
 * recorded, and gating with `on_missing_baseline: skip` blocks nothing at all while claiming to.
 */

function image(width: number, height: number, changes: Array<{ x: number; y: number; rgb: [number, number, number] }> = []): RasterImage {
  const data = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data[index * 4] = 240;
    data[index * 4 + 1] = 240;
    data[index * 4 + 2] = 240;
    data[index * 4 + 3] = 255;
  }
  for (const change of changes) {
    const offset = (change.y * width + change.x) * 4;
    data[offset] = change.rgb[0];
    data[offset + 1] = change.rgb[1];
    data[offset + 2] = change.rgb[2];
  }
  return { width, height, data };
}

const environment = { browser: "chromium", width: 1440, height: 1000, dpr: 1 };

async function harness(state: { png: Buffer }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "visual-gate-"));
  const deps: Partial<VisualDeps> = {
    capture: async () => ({ png: state.png, width: 10, height: 10, environment }),
    baselinePath: (app, scenario, shotId, key) => path.join(dir, `${app}-${scenario}-${shotId}-${key}.png`),
  };
  return { dir, deps };
}

const run = (dir: string, deps: Partial<VisualDeps>, config: unknown, runId = "r1") =>
  runVisual({
    appId: "app",
    scenarioId: "sc",
    runId,
    platform: "web",
    runDir: path.join(dir, runId),
    config: VisualConfigSchema.parse(config),
    deps,
  });

describe("visual gate config", () => {
  it("is off by default and blocks on diff / size_mismatch when enabled", () => {
    expect(VisualConfigSchema.parse({ shots: [{ id: "a" }] }).gate).toBeUndefined();
    const gate = VisualConfigSchema.parse({ shots: [{ id: "a" }], gate: { enabled: true } }).gate;
    expect(gate).toMatchObject({ enabled: true, on: ["diff", "size_mismatch"] });
    expect(VisualConfigSchema.parse({ shots: [{ id: "a" }] }).max_baseline_age_days).toBe(90);
  });

  it("refuses a gate that would silently never block", () => {
    expect(() =>
      VisualConfigSchema.parse({ on_missing_baseline: "skip", gate: { enabled: true }, shots: [{ id: "a" }] }),
    ).toThrow(/静默绕过/);
    // Without the gate the same policy is fine: skipping a comparison is a legitimate choice.
    expect(VisualConfigSchema.parse({ on_missing_baseline: "skip", shots: [{ id: "a" }] }).enabled).toBe(true);
  });
});

describe("visual gate evaluation", () => {
  it("leaves a diff as evidence when the gate is off", async () => {
    const state = { png: encodePng(image(10, 10)) };
    const { dir, deps } = await harness(state);
    await run(dir, deps, { shots: [{ id: "page" }] }, "r1");
    state.png = encodePng(image(10, 10, [{ x: 1, y: 1, rgb: [0, 0, 0] }]));
    const report = await run(dir, deps, { shots: [{ id: "page" }] }, "r2");
    expect(report.summary.diffs).toBe(1);
    expect(report.gate).toEqual({ enabled: false, on: [], blocking: [] });
    expect(report.shots[0]?.blocking).toBe(false);
  });

  it("blocks on the shot that changed when the gate is on", async () => {
    const state = { png: encodePng(image(10, 10)) };
    const { dir, deps } = await harness(state);
    const config = { gate: { enabled: true }, shots: [{ id: "page" }] };
    await run(dir, deps, config, "r1");
    state.png = encodePng(image(10, 10, [{ x: 1, y: 1, rgb: [0, 0, 0] }]));
    const report = await run(dir, deps, config, "r2");
    expect(report.gate.enabled).toBe(true);
    expect(report.gate.blocking).toEqual(["page"]);
    expect(report.shots[0]?.blocking).toBe(true);
  });

  it("does not block the run that records the baseline", async () => {
    const { dir, deps } = await harness({ png: encodePng(image(10, 10)) });
    const report = await run(dir, deps, { gate: { enabled: true }, shots: [{ id: "page" }] });
    expect(report.shots[0]?.status).toBe("new");
    expect(report.gate.blocking).toEqual([]);
  });

  it("blocks a config change only when the operator asks for it", async () => {
    const state = { png: encodePng(image(10, 10)) };
    const { dir, deps } = await harness(state);
    await run(dir, deps, { shots: [{ id: "page" }] }, "r1");
    // A threshold change makes the baseline stale: the comparison means something else now.
    const changed = { shots: [{ id: "page", threshold: 0 }] };
    expect((await run(dir, deps, changed, "r2")).shots[0]?.status).toBe("config_changed");
    expect((await run(dir, deps, changed, "r3")).gate.blocking).toEqual([]);
    const strict = { gate: { enabled: true, on: ["diff", "config_changed"] }, shots: [{ id: "page", threshold: 0 }] };
    expect((await run(dir, deps, strict, "r4")).gate.blocking).toEqual(["page"]);
  });

  it("reports how old the baseline it compared against was", async () => {
    const { dir, deps } = await harness({ png: encodePng(image(10, 10)) });
    // Same file name the injected `baselinePath` produces, so the meta lookup actually hits.
    const baselineFile = path.join(dir, "app-sc-page-chromium-1440x1000@1x.png");
    const meta: BaselineMeta = {
      app: "app",
      scenario: "sc",
      shot: "page",
      key: "chromium-1440x1000@1x",
      file: path.basename(baselineFile),
      width: 10,
      height: 10,
      environment,
      config_hash: "",
      created_at: new Date(Date.now() - 120 * 86_400_000).toISOString(),
      promoted_from: "old-run",
    };
    await mkdir(dir, { recursive: true });
    await writeBaseline(baselineFile, encodePng(image(10, 10)), meta);
    const report = await run(dir, deps, { shots: [{ id: "page" }] }, "r9");
    expect(report.shots[0]?.age_days).toBeGreaterThan(118);
    expect(report.shots[0]?.age_days).toBeLessThan(122);
  });

  it("keeps the gate empty when the platform cannot be captured at all", async () => {
    const report = await runVisual({
      appId: "app",
      scenarioId: "sc",
      runId: "r1",
      platform: "desktop",
      runDir: "/tmp/nowhere",
      config: VisualConfigSchema.parse({ gate: { enabled: true }, shots: [{ id: "page" }] }),
    });
    // Enabled but nothing to block: the run must not read as "the gate passed".
    expect(report.gate).toEqual({ enabled: true, on: ["diff", "size_mismatch"], blocking: [] });
    expect(report.unsupported_reason).toMatch(/桌面窗口截图未启用/);
  });

  it("counts blocking from the same status mapping the report uses", () => {
    const shots = [
      { id: "a", status: "diff" as const, blocking: true },
      { id: "b", status: "match" as const, blocking: false },
      { id: "c", status: "new" as const, blocking: true },
    ] as unknown as VisualShotResult[];
    const report = gateReport(VisualConfigSchema.parse({ shots: [VisualShotSchema.parse({ id: "a" })], gate: { enabled: true, on: ["diff"] } }), shots);
    // The pre-computed `blocking` flag wins: the gate does not re-derive it from the status.
    expect(report.blocking).toEqual(["a", "c"]);
    expect(gateReport(VisualConfigSchema.parse({ shots: [{ id: "a" }] }), shots).blocking).toEqual([]);
  });
});
