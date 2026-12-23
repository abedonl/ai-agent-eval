import { afterAll, beforeAll, describe, expect, it } from "vitest";
import YAML from "yaml";
import type { Server } from "node:http";
import { ScenariosConfigSchema, resolveOracle } from "../src/persona/schema.ts";
import { getTargetCatalog } from "../src/targets/catalog.ts";
import {
  buildSmokeScenario,
  buildTargetApp,
  listTargets,
  mergeTargetApp,
  mergeTargets,
  planTargetRemoval,
  TargetError,
  type CreateTargetInput,
} from "../src/targets/registry.ts";
import { startAdminServer } from "../src/admin/server.ts";

const empty = { curated: [], adhoc: [] };

function statusOf(fn: () => unknown): number {
  try {
    fn();
    return 0;
  } catch (error) {
    return error instanceof TargetError ? error.status : -1;
  }
}

describe("test target registry", () => {
  it("builds a web target with a generated id and static credentials", () => {
    const app = buildTargetApp({
      url: "https://example.com/app",
      username: "qa_user",
      password: "secret",
    }, empty);
    expect(app.id).toBe("web-example-com");
    expect(app.kind).toBe("web");
    expect(app.url).toBe("https://example.com/app");
    expect(app.api_base_url).toBe("https://example.com");
    expect(app.login).toMatchObject({ username_prefix: "qa_user", provision: "static" });
    // An externally hosted target must never be started or reset by the harness.
    expect(app.managed_env).toBe(false);
  });

  it("uses an explicit api_base_url and the api provision path", () => {
    const app = buildTargetApp({
      id: "my-web",
      kind: "web",
      url: "http://127.0.0.1:8501",
      api_base_url: "http://127.0.0.1:8123",
      username: "qa",
      password: "pw",
      provision: "api",
    }, empty);
    expect(app.api_base_url).toBe("http://127.0.0.1:8123");
    expect(app.login?.register_path).toBe("/v1/auth/register");
    expect(app.login?.provision).toBe("api");
  });

  it("rejects invalid ids, non-http urls, curated collisions and duplicate adhoc ids", () => {
    expect(statusOf(() => buildTargetApp({ id: "Bad Id", url: "https://example.com" }, empty))).toBe(400);
    expect(statusOf(() => buildTargetApp({ url: "ftp://example.com" }, empty))).toBe(400);
    expect(statusOf(() => buildTargetApp({ id: "taken", url: "https://example.com" }, {
      curated: [buildTargetApp({ id: "taken", url: "https://example.com" }, empty)],
      adhoc: [],
    }))).toBe(409);
    expect(statusOf(() => buildTargetApp({ id: "taken", url: "https://example.com" }, {
      curated: [],
      adhoc: [buildTargetApp({ id: "taken", url: "https://example.com" }, empty)],
    }))).toBe(409);
  });

  it("requires a window title for desktop targets", () => {
    expect(statusOf(() => buildTargetApp({ kind: "winforms", executable: "C:/apps/App.exe" }, empty))).toBe(400);
    const app = buildTargetApp({
      kind: "winforms",
      executable: "C:/apps/App.exe",
      window_title: "My App",
    }, empty);
    expect(app.id).toBe("desktop-app");
    expect(app.process_name).toBe("App");
    expect(app.admission_target).toBe("ready_uia");
  });

  it("edits a target in place while preserving harness-owned fields", () => {
    const base = buildTargetApp({
      id: "edit-me",
      url: "https://old.example.com/",
      username: "qa_user",
      password: "secret",
      provision: "static",
    }, empty);
    const curated = { ...base, app_env: { MODE: "fixture" }, api_env: { FAULT: "1" } };
    const updated = mergeTargetApp(curated, { url: "https://new.example.com/" }, { curated: [curated], adhoc: [] });
    expect(updated.id).toBe("edit-me");
    expect(updated.url).toBe("https://new.example.com/");
    expect(updated.login).toMatchObject({ username_prefix: "qa_user", password: "secret" });
    expect(updated.app_env).toEqual({ MODE: "fixture" });
    expect(updated.api_env).toEqual({ FAULT: "1" });
  });

  it("treats a hidden entry as a tombstone for both curated and ad-hoc targets", () => {
    const curatedApp = buildTargetApp({ id: "curated-one", url: "https://a.example.com" }, empty);
    const adhocApp = buildTargetApp({ id: "adhoc-one", url: "https://b.example.com" }, empty);
    // An override with edited values still wins while it is visible.
    const edited = { ...curatedApp, url: "https://a2.example.com" };
    const visible = mergeTargets([curatedApp, adhocApp], [edited]);
    expect(visible.find((target) => target.id === "curated-one")?.url).toBe("https://a2.example.com");
    expect(visible.map((target) => target.id)).toEqual(["curated-one", "adhoc-one"]);

    const hidden = mergeTargets([curatedApp], [{ ...curatedApp, hidden: true }, { ...adhocApp, hidden: true }]);
    expect(hidden).toHaveLength(0);
  });

  it("records when the console added a target so a new one can sort first", () => {
    const app = buildTargetApp({ id: "stamped", url: "https://example.com" }, empty);
    expect(app.added_at).toBeUndefined();
    const listed = mergeTargets([], [{ ...app, added_at: "2026-12-05T10:00:00.000Z" }]);
    expect(listed[0]?.added_at).toBe("2026-12-05T10:00:00.000Z");
  });

  it("plans removal as a tombstone for curated targets and a clean delete for ad-hoc ones", () => {
    const curatedApp = buildTargetApp({ id: "keep-file", url: "https://a.example.com" }, empty);
    const adhocApp = buildTargetApp({ id: "drop-me", url: "https://b.example.com" }, empty);
    const keepMe = buildTargetApp({ id: "other", url: "https://c.example.com" }, empty);

    const curatedPlan = planTargetRemoval(curatedApp, { curated: [curatedApp], adhoc: [keepMe] });
    // apps.yaml must stay untouched: the curated record becomes a hidden override.
    expect(curatedPlan.mode).toBe("hidden");
    expect(curatedPlan.tombstone).toMatchObject({ id: "keep-file", hidden: true });
    expect(curatedPlan.adhoc.map((app) => app.id)).toEqual(["other"]);

    const adhocPlan = planTargetRemoval(adhocApp, { curated: [curatedApp], adhoc: [adhocApp, keepMe] });
    expect(adhocPlan.mode).toBe("deleted");
    expect(adhocPlan.tombstone).toBeNull();
    expect(adhocPlan.adhoc.map((app) => app.id)).toEqual(["other"]);
  });

  it("generates a smoke scenario that passes the real scenario schema", () => {
    const app = buildTargetApp({ url: "https://example.com" }, empty);
    const draft = buildSmokeScenario(app);
    const parsed = ScenariosConfigSchema.parse(YAML.parse(draft.yaml) as unknown);
    expect(parsed.scenarios).toHaveLength(1);
    expect(parsed.scenarios[0]?.id).toBe("web-example-com-smoke");
    expect(parsed.scenarios[0]?.app).toBe("web-example-com");
    // No hard expects for an unknown target: the inferred oracle must be goal_judge.
    expect(resolveOracle(parsed.scenarios[0]!)).toBe("goal_judge");
  });

  it("lists curated and ad-hoc targets without duplicate ids", async () => {
    const targets = await listTargets();
    expect(targets.length).toBeGreaterThan(0);
    expect(new Set(targets.map((target) => target.id)).size).toBe(targets.length);
    expect(targets.some((target) => target.origin === "curated")).toBe(true);
  });

  it("groups variants and hides the console itself from the catalog", async () => {
    const catalog = await getTargetCatalog();
    expect(catalog.targets.some((target) => target.id === "web-127-0-0-1-4700")).toBe(false);
    for (const target of catalog.targets) {
      expect(target.group.length).toBeGreaterThan(0);
      expect(typeof target.auth_configured).toBe("boolean");
    }
    // Same executable / same hostname collapse into one visual group.
    const desktopGroups = catalog.targets.filter((target) => target.platform === "desktop").map((target) => target.group);
    expect(new Set(desktopGroups).size).toBeLessThan(desktopGroups.length);
  });
});

describe("admin target endpoints", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    const started = await startAdminServer({ port: 0 });
    server = started.server;
    base = started.url;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const get = async (path: string) => {
    const response = await fetch(`${base}${path}`);
    expect(response.ok).toBe(true);
    return response.json() as Promise<Record<string, unknown>>;
  };

  it("serves the target catalog and per-target detail", async () => {
    const catalog = await get("/api/targets");
    const targets = catalog.targets as Array<{ id: string; stats: { runs: number } }>;
    expect(Array.isArray(targets)).toBe(true);
    expect(Array.isArray(catalog.unregistered)).toBe(true);
    const first = targets[0];
    if (first) {
      const detail = await get(`/api/targets/${encodeURIComponent(first.id)}`);
      expect((detail.target as { id: string }).id).toBe(first.id);
      expect(Array.isArray(detail.recent_runs)).toBe(true);
    }
  });

  it("scopes runs, overview and stability to one test target", async () => {
    const all = await get("/api/runs");
    const apps = all.apps as string[];
    if (!apps.length) return;
    const app = apps[0]!;
    const scoped = await get(`/api/runs?app=${encodeURIComponent(app)}`);
    const rows = scoped.rows as Array<{ app: string }>;
    expect(rows.every((row) => row.app === app)).toBe(true);
    expect((scoped.total_all as number) <= (all.total_all as number)).toBe(true);

    const overview = await get(`/api/overview?app=${encodeURIComponent(app)}`);
    expect((overview.runs as number) <= (all.total_all as number)).toBe(true);
    expect(Array.isArray(overview.apps)).toBe(true);

    const stability = await get(`/api/stability?app=${encodeURIComponent(app)}`);
    expect(stability.totals).toBeTruthy();
  });

  it("rejects a malformed target submission without writing config", async () => {
    const response = await fetch(`${base}/api/targets`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "web", id: "Bad Id", url: "ftp://example.com" } satisfies CreateTargetInput),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    const body = await response.json() as { error: string };
    expect(body.error).toBeTruthy();
  });

  it("reports a missing target on delete instead of touching config", async () => {
    const response = await fetch(`${base}/api/targets/${encodeURIComponent("no-such-target")}`, { method: "DELETE" });
    expect(response.status).toBe(404);
    const body = await response.json() as { error: string };
    expect(body.error).toContain("不存在");
  });
});
