import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defaultStorageStateFile, resolveAuthState, storageStatePath } from "../src/web/auth-state.ts";
import { ROOT } from "../src/config/load.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "eval-auth-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("resolveAuthState", () => {
  it("returns null for an app without auth config", async () => {
    expect(await resolveAuthState({ id: "anon" })).toBeNull();
  });

  it("reuses a login window capture even without explicit auth config", async () => {
    // The console's login window writes to the default file but does not edit the target yaml.
    // A later run must find it, otherwise the human logs in and the gate returns every time.
    const saved = path.resolve(ROOT, "eval", "auth", "auto-reuse-test.json");
    await mkdir(path.dirname(saved), { recursive: true });
    await writeFile(saved, JSON.stringify({ cookies: [], origins: [] }), "utf8");
    try {
      const found = await resolveAuthState({ id: "auto-reuse-test" });
      expect(found).toMatchObject({ file: saved, stale: false });
    } finally {
      await rm(saved, { force: true });
    }
  });

  it("states how to create the file when the configured state is missing", async () => {
    const missing = path.join(dir, "nope.json");
    await expect(resolveAuthState({ id: "bili", auth: { storage_state: missing } }))
      .rejects.toThrow(/登录态文件不存在.*npm run auth -- --app bili/);
  });

  it("reports the age and flags a stale capture", async () => {
    const file = path.join(dir, "state.json");
    await writeFile(file, JSON.stringify({ cookies: [], origins: [] }), "utf8");
    const fresh = await resolveAuthState({ id: "bili", auth: { storage_state: file } });
    expect(fresh).toMatchObject({ file, stale: false });
    expect(fresh!.age_hours).toBeLessThan(1);

    // Backdate the file instead of faking the clock: the resolver reads mtime.
    const { utimes } = await import("node:fs/promises");
    const old = new Date(Date.now() - 10 * 24 * 3600 * 1000);
    await utimes(file, old, old);
    const stale = await resolveAuthState({ id: "bili", auth: { storage_state: file, max_age_hours: 24 } });
    expect(stale!.stale).toBe(true);
    expect(stale!.age_hours).toBeGreaterThan(200);
  });

  it("keeps relative paths anchored at the repo root", () => {
    const resolved = storageStatePath("eval/auth/x.json");
    expect(path.isAbsolute(resolved)).toBe(true);
    expect(resolved.endsWith(path.join("eval", "auth", "x.json"))).toBe(true);
  });

  it("has a conventional default location per app", () => {
    expect(defaultStorageStateFile("web-t-bilibili-com")).toBe(
      path.join("eval", "auth", "web-t-bilibili-com.json"),
    );
  });
});
