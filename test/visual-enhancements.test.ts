import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VisualConfigSchema } from "../src/visual/schema.ts";
import { captureStepShots, runVisual, type VisualDeps } from "../src/visual/run.ts";
import { encodePng, type RasterImage } from "../src/visual/png.ts";
import { pruneStaleBaselines } from "../src/visual/store.ts";
import type { DesktopEvidenceShot } from "../src/visual/desktop.ts";
import { ROOT } from "../src/config/load.ts";

/** Reports store repo-relative paths; a temp runDir outside ROOT stays absolute on Windows. */
function reported(file: string): string {
  return path.isAbsolute(file) ? file : path.resolve(ROOT, file);
}

function raster(width = 4, height = 3): RasterImage {
  return { width, height, data: Buffer.alloc(width * height * 4, 255) };
}

async function tmp(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

const baseDeps: Pick<VisualDeps, "capture" | "readBaseline" | "writeBaseline" | "baselinePath" | "now"> = {
  capture: async () => ({ png: encodePng(raster()), width: 4, height: 3, environment: { browser: "chromium", width: 4, height: 3, dpr: 1 } }),
  readBaseline: async () => null,
  writeBaseline: async () => undefined,
  baselinePath: (_app, _scenario, shot, key) => path.join(os.tmpdir(), `${shot}-${key}.png`),
  now: () => new Date("2026-12-08T00:00:00Z"),
};

function desktopShot(): DesktopEvidenceShot {
  const png = encodePng(raster(8, 6));
  return {
    png,
    width: 8,
    height: 6,
    key: "cua-desktop-evidence-8x6@0x",
    environment: { browser: "cua-desktop-evidence", width: 8, height: 6, dpr: 0 },
    capture: { max_long_edge: 1280, scale: 1 },
  };
}

describe("visual capture-point schema", () => {
  it("defaults to terminal-only so existing scenarios are unchanged", () => {
    const config = VisualConfigSchema.parse({ shots: [{ id: "page" }] });
    expect(config.at).toEqual(["terminal"]);
    expect(config.prune_stale).toBe(false);
    expect(config.desktop_capture).toBeUndefined();
  });

  it("rejects duplicate capture points and out-of-range desktop settings", () => {
    expect(() => VisualConfigSchema.parse({ shots: [{ id: "x" }], at: ["step", "step"] })).toThrow();
    expect(() => VisualConfigSchema.parse({ shots: [{ id: "x" }], desktop_capture: { max_long_edge: 9999 } })).toThrow();
  });

  it("refuses to combine desktop evidence with a pixel gate", () => {
    expect(() => VisualConfigSchema.parse({
      shots: [{ id: "x" }],
      desktop_capture: {},
      gate: { enabled: true, on: ["diff"] },
    })).toThrow(/不能作为像素门禁依据/);
  });
});

describe("per-step visual evidence", () => {
  it("writes one PNG per step and shot, without reading or promoting a baseline", async () => {
    const dir = await tmp("visual-step-");
    try {
      const config = VisualConfigSchema.parse({
        at: ["terminal", "step"],
        shots: [{ id: "page" }],
      });
      let baselineReads = 0;
      let baselineWrites = 0;
      const deps: Partial<VisualDeps> = {
        ...baseDeps,
        readBaseline: async () => { baselineReads += 1; return null; },
        writeBaseline: async () => { baselineWrites += 1; },
      };
      const rows = await captureStepShots({
        appId: "app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "web", config, step: 3, deps,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ step: 3, shot_id: "page", status: "captured", width: 4, height: 3 });
      expect((await stat(reported(rows[0]!.file))).isFile()).toBe(true);
      expect(baselineReads).toBe(0);
      expect(baselineWrites).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op when step capture is not requested", async () => {
    const dir = await tmp("visual-step-off-");
    try {
      const rows = await captureStepShots({
        appId: "app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "web", config: VisualConfigSchema.parse({ shots: [{ id: "page" }] }), step: 1,
      });
      expect(rows).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records a failed step shot instead of aborting the remaining shots", async () => {
    const dir = await tmp("visual-step-fail-");
    try {
      const config = VisualConfigSchema.parse({ at: ["step"], shots: [{ id: "a" }, { id: "b" }] });
      let calls = 0;
      const rows = await captureStepShots({
        appId: "app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "web", config, step: 1,
        deps: { ...baseDeps, capture: async () => {
          calls += 1;
          if (calls === 1) throw new Error("页面已关闭");
          return { png: encodePng(raster()), width: 4, height: 3, environment: { browser: "chromium", width: 4, height: 3, dpr: 1 } };
        } },
      });
      expect(rows.map((row) => row.status)).toEqual(["error", "captured"]);
      expect(rows[0]!.detail).toContain("页面已关闭");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("desktop evidence screenshots", () => {
  it("saves a PNG as evidence with frozen capture settings and no baseline", async () => {
    const dir = await tmp("visual-desktop-");
    try {
      const config = VisualConfigSchema.parse({
        shots: [{ id: "window" }],
        desktop_capture: { max_long_edge: 1280, scale: 1 },
      });
      let writes = 0;
      const report = await runVisual({
        appId: "desktop-app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "desktop", config,
        deps: { ...baseDeps, writeBaseline: async () => { writes += 1; } },
        desktopCapture: async () => desktopShot(),
      });
      expect(report.evidence_only).toBe(true);
      expect(report.summary).toMatchObject({ total: 1, evidence: 1, new: 0, diffs: 0 });
      expect(report.shots[0]).toMatchObject({
        status: "evidence", width: 8, height: 6, key: "cua-desktop-evidence-8x6@0x",
        baseline: null, blocking: false,
      });
      expect(report.shots[0]!.evidence_capture).toEqual({ max_long_edge: 1280, scale: 1 });
      expect(report.gate.enabled).toBe(false);
      expect(writes).toBe(0);
      expect((await stat(reported(report.shots[0]!.current!))).isFile()).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("still reports an explicit unsupported reason when desktop_capture is absent", async () => {
    const dir = await tmp("visual-desktop-off-");
    try {
      const report = await runVisual({
        appId: "desktop-app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "desktop", config: VisualConfigSchema.parse({ shots: [{ id: "window" }] }),
      });
      expect(report.unsupported_reason).toContain("DPI");
      expect(report.summary.total).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not let a hand-written config claim a gate over evidence images", async () => {
    const dir = await tmp("visual-desktop-gate-");
    try {
      const parsed = VisualConfigSchema.parse({
        shots: [{ id: "window" }], desktop_capture: {},
      });
      const config = { ...parsed, gate: { enabled: true, on: ["diff" as const] } };
      const report = await runVisual({
        appId: "desktop-app", scenarioId: "sc", runId: "r", runDir: dir,
        platform: "desktop", config, desktopCapture: async () => desktopShot(),
      });
      expect(report.gate.enabled).toBe(false);
      expect(report.gate.blocking).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("stale baseline pruning", () => {
  it("lists expired baselines in dry-run and only deletes on apply", async () => {
    const root = await tmp("visual-prune-");
    try {
      const dir = path.join(root, "app", "scenario");
      await mkdir(dir, { recursive: true });
      const oldFile = path.join(dir, "old.png");
      const newFile = path.join(dir, "new.png");
      await writeFile(oldFile, "old");
      await writeFile(newFile, "new");
      await writeFile(path.join(dir, "meta.json"), JSON.stringify({ version: 1, shots: {
        "old.png": {
          app: "app", scenario: "scenario", shot: "old", key: "k", file: "old.png",
          width: 1, height: 1, environment: { browser: "chromium", width: 1, height: 1, dpr: 1 },
          config_hash: "h", created_at: "2026-01-01T00:00:00Z", promoted_from: null,
        },
        "new.png": {
          app: "app", scenario: "scenario", shot: "new", key: "k", file: "new.png",
          width: 1, height: 1, environment: { browser: "chromium", width: 1, height: 1, dpr: 1 },
          config_hash: "h", created_at: "2026-12-01T00:00:00Z", promoted_from: null,
        },
        "unknown.png": {
          app: "app", scenario: "scenario", shot: "unknown", key: "k", file: "unknown.png",
          width: 1, height: 1, environment: { browser: "chromium", width: 1, height: 1, dpr: 1 },
          config_hash: "h", created_at: "not-a-date", promoted_from: null,
        },
      } }));

      const preview = await pruneStaleBaselines({ maxAgeDays: 30, now: new Date("2026-12-08T00:00:00Z"), root });
      expect(preview.dry_run).toBe(true);
      expect(preview.expired).toHaveLength(1);
      expect(preview.removed).toEqual([]);
      expect((await stat(oldFile)).isFile()).toBe(true);

      const applied = await pruneStaleBaselines({ maxAgeDays: 30, now: new Date("2026-12-08T00:00:00Z"), apply: true, root });
      expect(applied.removed).toHaveLength(1);
      expect(applied.kept).toBe(2); // fresh + unparseable timestamp are both kept
      expect(await stat(oldFile).catch(() => null)).toBeNull();
      const meta = JSON.parse(await readFile(path.join(dir, "meta.json"), "utf8"));
      expect(Object.keys(meta.shots)).toEqual(["new.png", "unknown.png"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("is invoked by runVisual only when prune_stale is enabled", async () => {
    const dir = await tmp("visual-prune-hook-");
    try {
      let calls = 0;
      const deps: Partial<VisualDeps> = {
        ...baseDeps,
        pruneStale: async () => { calls += 1; return { expired: [], removed: [], missing_files: [], kept: 0, dry_run: false }; },
      };
      const off = VisualConfigSchema.parse({ shots: [{ id: "page" }] });
      await runVisual({ appId: "a", scenarioId: "s", runId: "r", runDir: dir, platform: "web", config: off, deps });
      expect(calls).toBe(0);

      const on = { ...off, prune_stale: true };
      const report = await runVisual({ appId: "a", scenarioId: "s", runId: "r", runDir: dir, platform: "web", config: on, deps });
      expect(calls).toBe(1);
      expect(report.prune).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
