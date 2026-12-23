import { mkdtemp, readFile, rm, stat, writeFile, mkdir, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodePng, encodePng, cropTop, type RasterImage } from "../src/visual/png.ts";
import { describeDiff, diffRasters } from "../src/visual/diff.ts";
import { baselineFileName, environmentKey, promoteRunToBaselines } from "../src/visual/store.ts";
import { VisualConfigSchema, VisualShotSchema } from "../src/visual/schema.ts";
import { runVisual, summarizeShots, type VisualDeps, type VisualShotResult } from "../src/visual/run.ts";

/** A flat image with one optional pixel painted another colour. */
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

async function tmp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("png codec", () => {
  it("round-trips an RGBA image without changing a pixel", () => {
    const source = image(7, 5, [{ x: 3, y: 2, rgb: [12, 34, 56] }]);
    const decoded = decodePng(encodePng(source));
    expect(decoded.width).toBe(7);
    expect(decoded.height).toBe(5);
    expect(decoded.data.equals(source.data)).toBe(true);
  });

  it("refuses a file that is not a png instead of guessing", () => {
    expect(() => decodePng(Buffer.from("not a png at all"))).toThrow(/不是 PNG/);
  });

  it("crops only the top rows when the page is too tall", () => {
    const cropped = cropTop(image(4, 10), 3);
    expect(cropped.height).toBe(3);
    expect(cropped.data.length).toBe(4 * 3 * 4);
  });
});

describe("pixel diff", () => {
  it("reports no change for identical images", () => {
    const result = diffRasters(image(10, 10), image(10, 10));
    expect(result.changed_pixels).toBe(0);
    expect(result.changed_ratio).toBe(0);
    expect(result.bounds).toBeNull();
  });

  it("treats a sub-tolerance difference as antialiasing, not a layout change", () => {
    const before = image(10, 10);
    const after = image(10, 10, [{ x: 1, y: 1, rgb: [245, 245, 245] }]);
    // 5/255 ≈ 0.02, below the default 0.1 tolerance.
    expect(diffRasters(before, after).changed_pixels).toBe(0);
    // With tolerance 0 the same pixel is a difference: the knob actually does something.
    expect(diffRasters(before, after, { pixelTolerance: 0 }).changed_pixels).toBe(1);
  });

  it("reports the bounding box of the changed region", () => {
    const before = image(20, 20);
    const after = image(20, 20, [
      { x: 4, y: 6, rgb: [0, 0, 0] },
      { x: 9, y: 8, rgb: [0, 0, 0] },
    ]);
    const result = diffRasters(before, after, { pixelTolerance: 0 });
    expect(result.changed_pixels).toBe(2);
    expect(result.bounds).toEqual({ x: 4, y: 6, width: 6, height: 3 });
    expect(result.diff_image).not.toBeNull();
  });

  it("flags a size change instead of comparing the overlapping corner", () => {
    const result = diffRasters(image(10, 10), image(10, 12));
    expect(result.size_mismatch).toBe(true);
    expect(result.diff_image).toBeNull();
    expect(describeDiff(result)).toMatch(/尺寸/);
  });

  it("states both the measured and the allowed ratio", () => {
    const result = diffRasters(image(10, 10), image(10, 10, [{ x: 0, y: 0, rgb: [0, 0, 0] }]), {
      maxChangedRatio: 0.002,
    });
    expect(describeDiff(result)).toContain("1 像素变化");
    expect(describeDiff(result)).toContain("允许 0.200%");
  });
});

describe("baseline key", () => {
  it("separates browsers, viewports and pixel ratios", () => {
    expect(environmentKey({ browser: "chromium", width: 1440, height: 1000, dpr: 1 })).toBe("chromium-1440x1000@1x");
    expect(environmentKey({ browser: "firefox", width: 1440, height: 1000, dpr: 1 })).not.toBe("chromium-1440x1000@1x");
    expect(environmentKey({ browser: "chromium", width: 1280, height: 1000, dpr: 1 })).not.toBe("chromium-1440x1000@1x");
    // A fractional ratio must not collapse to the same key as 1x.
    expect(environmentKey({ browser: "chromium", width: 1440, height: 1000, dpr: 1.5 })).toBe("chromium-1440x1000@1.50x");
  });

  it("keeps the shot id readable in the file name", () => {
    expect(baselineFileName("order card", "chromium-1440x1000@1x")).toBe("order-card__chromium-1440x1000@1x.png");
  });
});

describe("visual config", () => {
  it("applies capture defaults and refuses an element shot without a selector", () => {
    const config = VisualConfigSchema.parse({ shots: [{ id: "final" }] });
    expect(config.enabled).toBe(true);
    expect(config.on_missing_baseline).toBe("record");
    expect(config.shots[0]?.scope).toBe("viewport");
    expect(config.shots[0]?.threshold).toBe(0.002);
    expect(config.shots[0]?.pixel_tolerance).toBe(0.1);
    expect(() => VisualShotSchema.parse({ id: "x", scope: "element" })).toThrow(/selector/);
    expect(() => VisualShotSchema.parse({ id: "x", scope: "viewport", selector: "#a" })).toThrow(/只有 element/);
  });

  it("refuses an enabled config with no shots and duplicate shot ids", () => {
    expect(() => VisualConfigSchema.parse({ shots: [] })).toThrow(/至少要给一张截图/);
    expect(() => VisualConfigSchema.parse({ shots: [{ id: "a" }, { id: "a" }] })).toThrow(/重复/);
    // Disabled with no shots is a legitimate "off" switch, not an error.
    expect(VisualConfigSchema.parse({ enabled: false }).shots).toEqual([]);
  });
});

describe("visual run", () => {
  const environment = { browser: "chromium", width: 1440, height: 1000, dpr: 1 };

  function shot(id: string, overrides: Record<string, unknown> = {}) {
    return VisualShotSchema.parse({ id, ...overrides });
  }

  async function harness(state: { png: Buffer; width?: number; height?: number }) {
    const dir = await tmp("visual-run-");
    const deps: Partial<VisualDeps> = {
      capture: async () => ({
        png: state.png,
        width: state.width ?? 10,
        height: state.height ?? 10,
        environment,
      }),
      baselinePath: (app, scenario, shotId, key) => path.join(dir, `${app}-${scenario}-${shotId}-${key}.png`),
    };
    return { dir, deps };
  }

  it("creates a baseline on the first run, matches the second, and diffs a real change", async () => {
    const state = { png: encodePng(image(10, 10)) };
    const { dir, deps } = await harness(state);
    const base = { appId: "app", scenarioId: "sc", platform: "web" as const };

    const first = await runVisual({ ...base, runId: "r1", runDir: path.join(dir, "r1"), config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }), deps });
    expect(first.shots[0]?.status).toBe("new");
    expect(first.summary.new).toBe(1);

    const second = await runVisual({ ...base, runId: "r2", runDir: path.join(dir, "r2"), config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }), deps });
    expect(second.shots[0]?.status).toBe("match");

    // Changing the threshold changes what the comparison means: re-confirm, don't call it a regression.
    const third = await runVisual({
      ...base,
      runId: "r3",
      runDir: path.join(dir, "r3"),
      config: VisualConfigSchema.parse({ shots: [{ id: "page", threshold: 0 }] }),
      deps,
    });
    expect(third.shots[0]?.status).toBe("config_changed");

    // Back to the baseline's own config, still the same image: match again.
    const fourth = await runVisual({ ...base, runId: "r4", runDir: path.join(dir, "r4"), config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }), deps });
    expect(fourth.shots[0]?.status).toBe("match");

    // Now the page really changed, above the 0.2% threshold of a 10×10 image (1 pixel = 1%).
    state.png = encodePng(image(10, 10, [{ x: 2, y: 2, rgb: [0, 0, 0] }]));
    const fifth = await runVisual({ ...base, runId: "r5", runDir: path.join(dir, "r5"), config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }), deps });
    expect(fifth.shots[0]?.status).toBe("diff");
    expect(fifth.shots[0]?.diff).toMatch(/page\.diff\.png$/);
    expect(await stat(path.join(dir, "r5", "visual", "page.diff.png")).then((info) => info.isFile())).toBe(true);
  });

  it("respects on_missing_baseline: skip, and writes nothing", async () => {
    const { dir, deps } = await harness({ png: encodePng(image(10, 10)) });
    const report = await runVisual({
      appId: "app",
      scenarioId: "sc",
      runId: "r1",
      platform: "web",
      runDir: path.join(dir, "r1"),
      config: VisualConfigSchema.parse({ on_missing_baseline: "skip", shots: [{ id: "page" }] }),
      deps,
    });
    expect(report.shots[0]?.status).toBe("skipped");
    expect(report.summary.new).toBe(0);
  });

  it("reports a resized element as size_mismatch, not as a new baseline", async () => {
    const state = { png: encodePng(image(10, 10)) };
    const { dir, deps } = await harness(state);
    const config = VisualConfigSchema.parse({ shots: [{ id: "card", scope: "element", selector: "#card" }] });
    await runVisual({ appId: "app", scenarioId: "sc", runId: "r1", platform: "web", runDir: path.join(dir, "r1"), config, deps });
    state.png = encodePng(image(10, 14));
    const second = await runVisual({ appId: "app", scenarioId: "sc", runId: "r2", platform: "web", runDir: path.join(dir, "r2"), config, deps });
    expect(second.shots[0]?.status).toBe("size_mismatch");
  });

  it("records an error for a shot instead of failing the whole run", async () => {
    const { dir, deps } = await harness({ png: encodePng(image(4, 4)) });
    const report = await runVisual({
      appId: "app",
      scenarioId: "sc",
      runId: "r1",
      platform: "web",
      runDir: path.join(dir, "r1"),
      config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }),
      deps: { ...deps, capture: async () => { throw new Error("页面已关闭"); } },
    });
    expect(report.shots[0]?.status).toBe("error");
    expect(report.shots[0]?.detail).toContain("页面已关闭");
    expect(report.summary.errors).toBe(1);
  });

  it("says out loud that desktop is not covered", async () => {
    const report = await runVisual({
      appId: "app",
      scenarioId: "sc",
      runId: "r1",
      platform: "desktop",
      runDir: "/tmp/nowhere",
      config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }),
    });
    expect(report.shots).toHaveLength(0);
    expect(report.unsupported_reason).toMatch(/桌面窗口截图未启用/);
  });

  it("counts statuses once, in one place", () => {
    const rows = ["match", "diff", "size_mismatch", "new", "config_changed", "skipped", "error"].map((status) => ({
      id: status,
      status,
    })) as VisualShotResult[];
    const summary = summarizeShots(rows);
    expect(summary).toEqual({
      total: 7,
      matched: 1,
      diffs: 2,
      new: 1,
      config_changed: 1,
      skipped: 1,
      evidence: 0,
      errors: 1,
    });
  });
});

describe("promotion", () => {
  it("copies a run's screenshots into baselines and records where they came from", async () => {
    const dir = await tmp("visual-promote-");
    const runDir = path.join(dir, "run");
    await mkdir(path.join(runDir, "visual"), { recursive: true });
    const png = encodePng(image(6, 4));
    await writeFile(path.join(runDir, "visual", "page.png"), png);
    const rel = path.relative(process.cwd(), path.join(runDir, "visual", "page.png")).split(path.sep).join("/");
    await writeFile(path.join(runDir, "run.json"), JSON.stringify({
      run_id: "run-1",
      app: "promote-app",
      scenario: { id: "promote-sc" },
      visual: {
        shots: [{
          id: "page",
          status: "diff",
          current: rel,
          key: "chromium-1440x1000@1x",
          width: 6,
          height: 4,
          environment: { browser: "chromium", width: 1440, height: 1000, dpr: 1 },
        }],
      },
    }), "utf8");

    try {
      const result = await promoteRunToBaselines(runDir);
      expect(result.copied).toHaveLength(1);
      expect(result.copied[0]?.promoted_from).toBe("run-1");
      expect(result.copied[0]?.shot).toBe("page");
      const stored = await readFile(path.resolve(process.cwd(), "eval", "baselines", "visual", "promote-app", "promote-sc", result.copied[0]!.file));
      expect(stored.equals(png)).toBe(true);
    } finally {
      // Promotion writes into the repo by design; the test owns cleaning up its own app folder.
      // `rmdir` only succeeds when nothing else is left, so a real baseline is never deleted.
      await rm(path.resolve(process.cwd(), "eval", "baselines", "visual", "promote-app"), { recursive: true, force: true });
      await rmdir(path.resolve(process.cwd(), "eval", "baselines", "visual")).catch(() => undefined);
    }
  });

  it("reports a shot it could not promote instead of silently skipping it", async () => {
    const dir = await tmp("visual-promote-miss-");
    await writeFile(path.join(dir, "run.json"), JSON.stringify({
      run_id: "run-2",
      app: "a",
      scenario: { id: "s" },
      visual: { shots: [{ id: "page", status: "error", current: "nowhere.png" }] },
    }), "utf8");
    const result = await promoteRunToBaselines(dir);
    expect(result.copied).toHaveLength(0);
    expect(result.missing[0]).toContain("page");
  });
});
