import { readFile } from "node:fs/promises";
import path from "node:path";
import { ROOT } from "../config/load.ts";

export interface SeedConfig {
  path: string;
  template: string;
  sql: string;
}

/**
 * Seed app state that a fresh account cannot have (e.g. an onboarding plan).
 * The SQL binds username, template contents and an ISO timestamp, in that order.
 */
export async function seedSqlite(config: SeedConfig, username: string): Promise<void> {
  // Loaded on demand: a static import makes Node print "SQLite is experimental" in front of
  // every single command (including `doctor` and `help`), which reads like a broken install.
  // Most runs never seed a database and should not pay for that warning.
  const { DatabaseSync } = await import("node:sqlite");
  const template = await readFile(path.resolve(ROOT, config.template), "utf8");
  const db = new DatabaseSync(config.path);
  try {
    db.prepare(config.sql).run(username, template, new Date().toISOString());
  } finally {
    db.close();
  }
}
