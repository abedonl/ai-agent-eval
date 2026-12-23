import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import YAML from "yaml";

/**
 * Manual overrides on top of the automatic quarantine rule.
 *
 * The automatic rule answers "does this scenario flip often enough to distrust it?". It cannot
 * answer "did someone just fix it?" — and without a way to say that, a fixed scenario stays
 * quarantined until its old flaky batches slide out of the window, which can be two weeks of it
 * being excluded from pass rates while nobody notices it is green again.
 *
 * `release` is a claim, not a permission slip:
 *   - it only suppresses quarantine while no new flaky batch appears after the claim; one new
 *     flip marks it `falsified` and the scenario is quarantined again (otherwise "release" would
 *     be a permanent immunity button, which is how quarantine lists become lies);
 *   - it can carry an `until` date, after which the automatic rule decides again;
 *   - it must state a reason.
 *
 * `hold` is the opposite claim: keep it quarantined even while the window looks clean, because the
 * evidence aged out rather than the problem being fixed.
 */

export const QuarantineActionSchema = z.enum(["release", "hold"]);
export type QuarantineAction = z.infer<typeof QuarantineActionSchema>;

const Isoish = z.string().min(1).refine((value) => !Number.isNaN(Date.parse(value)), "时间必须能被解析");
const DateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期格式必须是 YYYY-MM-DD");

export const QuarantineOverrideSchema = z.object({
  scenario: z.string().min(1),
  action: QuarantineActionSchema,
  /** Why the automatic judgement is being overridden. Required: an unexplained override is a guess. */
  reason: z.string().min(1),
  /** When the claim was made. Flaky batches after this point falsify a `release`. */
  claimed_at: Isoish,
  /** For `release`: stop suppressing quarantine after this date and let the rule decide. */
  until: DateOnly.optional(),
}).superRefine((override, ctx) => {
  if (override.action === "hold" && override.until) {
    ctx.addIssue({ code: "custom", path: ["until"], message: "hold 没有到期日：要解除就删掉这条覆盖，而不是等它过期" });
  }
});

export type QuarantineOverride = z.infer<typeof QuarantineOverrideSchema>;

export const QuarantineFileSchema = z.object({
  version: z.literal(1),
  updated_at: z.string().optional(),
  overrides: z.array(QuarantineOverrideSchema).default([]),
}).superRefine((file, ctx) => {
  const seen = new Set<string>();
  for (const override of file.overrides) {
    if (seen.has(override.scenario)) {
      // Two claims about one scenario: whichever is read first wins silently.
      ctx.addIssue({ code: "custom", path: ["overrides"], message: `同一场景有多条覆盖：${override.scenario}` });
    }
    seen.add(override.scenario);
  }
});

export type QuarantineFile = z.infer<typeof QuarantineFileSchema>;

export type OverrideState = "active" | "expired" | "falsified";

export interface QuarantineVerdict {
  scenario: string;
  action: QuarantineAction;
  state: OverrideState;
  reason: string;
  claimed_at: string;
  until: string | null;
  /** Flaky batches whose `ended_at` is after the claim. Non-zero falsifies a release. */
  flaky_after_claim: number;
  /** What the automatic rule said, before the override. */
  automatic: boolean;
  /** What the report should use. */
  quarantined: boolean;
}

export interface QuarantineInputRow {
  scenario_id: string;
  quarantined: boolean;
}

export interface QuarantineInputBatch {
  scenario_id: string;
  flaky: boolean;
  ended_at: string;
}

const today = (now: Date): string => now.toISOString().slice(0, 10);

export function judgeOverride(
  override: QuarantineOverride,
  input: { automatic: boolean; flakyAfterClaim: number; now: Date },
): QuarantineVerdict {
  const base = {
    scenario: override.scenario,
    action: override.action,
    reason: override.reason,
    claimed_at: override.claimed_at,
    until: override.until ?? null,
    flaky_after_claim: input.flakyAfterClaim,
    automatic: input.automatic,
  };
  if (override.action === "hold") {
    return { ...base, state: "active", quarantined: true };
  }
  if (input.flakyAfterClaim > 0) {
    // The fix did not hold. Re-arm immediately: the claim is what failed, not the rule.
    return { ...base, state: "falsified", quarantined: true };
  }
  if (override.until && override.until < today(input.now)) {
    return { ...base, state: "expired", quarantined: input.automatic };
  }
  return { ...base, state: "active", quarantined: false };
}

/**
 * Applies overrides to the automatic verdicts. Returns one verdict per override plus the effective
 * `quarantined` flag for the scenarios that were touched, so the caller can keep the report types
 * plain and the decision in one place.
 */
export function applyQuarantineOverrides(
  rows: QuarantineInputRow[],
  batches: QuarantineInputBatch[],
  overrides: QuarantineOverride[],
  options: { now?: Date } = {},
): Map<string, QuarantineVerdict> {
  const now = options.now ?? new Date();
  const byScenario = new Map(rows.map((row) => [row.scenario_id, row]));
  const verdicts = new Map<string, QuarantineVerdict>();
  for (const override of overrides) {
    const row = byScenario.get(override.scenario);
    // A scenario with no runs in the window has nothing to quarantine: the override is kept in the
    // file (the claim outlives the window) but does not produce a row.
    if (!row) continue;
    const flakyAfterClaim = batches.filter((batch) =>
      batch.scenario_id === override.scenario
      && batch.flaky
      && batch.ended_at > override.claimed_at).length;
    verdicts.set(override.scenario, judgeOverride(override, {
      automatic: row.quarantined,
      flakyAfterClaim,
      now,
    }));
  }
  return verdicts;
}

export async function loadQuarantineFile(file: string): Promise<QuarantineFile> {
  try {
    return QuarantineFileSchema.parse(YAML.parse(await readFile(file, "utf8")) ?? { version: 1 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, overrides: [] };
    throw error;
  }
}

export async function loadQuarantineOverrides(file: string): Promise<QuarantineOverride[]> {
  return (await loadQuarantineFile(file)).overrides;
}

export async function saveQuarantineOverrides(file: string, overrides: QuarantineOverride[]): Promise<void> {
  const payload: QuarantineFile = { version: 1, updated_at: new Date().toISOString(), overrides };
  // Validated before writing: a syntactically fine but semantically wrong file would be rejected
  // on the next read, which turns "I exempted it" into "the report command now crashes".
  QuarantineFileSchema.parse(payload);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, YAML.stringify(payload, { lineWidth: 0 }), "utf8");
  await rename(tmp, file);
}

/** Adds or replaces the override for one scenario. Existing entries for other scenarios survive. */
export function upsertOverride(overrides: QuarantineOverride[], override: QuarantineOverride): QuarantineOverride[] {
  const others = overrides.filter((entry) => entry.scenario !== override.scenario);
  return [...others, override].sort((a, b) => a.scenario.localeCompare(b.scenario));
}

export function removeOverride(overrides: QuarantineOverride[], scenario: string): QuarantineOverride[] {
  return overrides.filter((entry) => entry.scenario !== scenario);
}

/** Default file location: next to the rest of the harness config, versioned with it. */
export const QUARANTINE_FILE = path.join(process.cwd(), "eval", "config", "quarantine.yaml");
