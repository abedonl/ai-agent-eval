import { z } from "zod";
import { ExpectSchema, type Expect } from "../config/schema.ts";
import type { ExpectResult } from "../oracle/hard.ts";

/**
 * Per-step invariants (testing-gaps P1-5 后半).
 *
 * A final-state assertion answers one question: "is the world correct now?". It cannot see the
 * run that got there. A product that opens a duplicate order at step 3 and deletes it at step 7
 * passes every end-state check while showing the user a broken screen in between — and that
 * intermediate state is exactly what a user would have complained about.
 *
 * So an invariant is an assertion evaluated *after an action*, not at the end. It is declared
 * next to `expect` and reuses the same `Expect` schema on purpose: one vocabulary for "what is
 * true", evaluated at two different moments. The differences are only in the plumbing:
 *
 *  - evaluation is capped (`max_checks`), because "after every action" over a long run turns one
 *    assertion into a hundred HTTP calls;
 *  - only the *first* violation per rule is recorded (`repeats` counts the rest), because forty
 *    copies of the same broken invariant is one finding, not forty;
 *  - a violation never aborts the run. Stopping would destroy the end-state evidence that makes
 *    the violation interpretable, and `on_fail: fail` already settles the verdict.
 */

/** Types that read state the run does not have until it ends. Declaring one is a config error. */
export const LATE_EXPECT_TYPES = new Set<Expect["type"]>(["signal"]);
/** Web-only types: a desktop window has no DOM, no URL and no console. */
export const WEB_ONLY_EXPECT_TYPES = new Set<Expect["type"]>(["web_text", "url_matches", "console_no_error"]);

export const InvariantSchema = z.object({
  /** Stable id: it is what the report, the gate reason and the triage row all refer to. */
  id: z.string().min(1),
  expect: ExpectSchema,
  /**
   * Evaluate after every Nth observation (1 = every action). Network assertions should use a
   * larger N: they cost a round-trip each and the state they read rarely changes every click.
   */
  every: z.number().int().positive().max(50).default(1),
  /** Do not evaluate before this 1-based step: the app is allowed to be empty at the start. */
  from_step: z.number().int().positive().default(1),
  /** `fail` settles the product verdict; `warn` records the violation and changes nothing. */
  on_fail: z.enum(["fail", "warn"]).default("fail"),
});

export const InvariantsConfigSchema = z
  .object({
    /** Hard cap on evaluations per run; a long run must not multiply into hundreds of probes. */
    max_checks: z.number().int().positive().max(1000).default(80),
    rules: z.array(InvariantSchema).min(1),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    for (const rule of config.rules) {
      if (seen.has(rule.id)) {
        ctx.addIssue({ code: "custom", path: ["rules"], message: `不变量 id 重复：${rule.id}` });
      }
      seen.add(rule.id);
      if (LATE_EXPECT_TYPES.has(rule.expect.type)) {
        ctx.addIssue({
          code: "custom",
          path: ["rules"],
          message: `不变量 ${rule.id} 不能用 ${rule.expect.type}：这类信号要等整轮结束才算得出来，逐步校验只会得到"不可用"`,
        });
      }
    }
  });

export type InvariantRule = z.infer<typeof InvariantSchema>;
export type InvariantsConfig = z.infer<typeof InvariantsConfigSchema>;

export interface InvariantViolation {
  id: string;
  /** 1-based step number of the *first* violation. */
  step: number;
  detail: string;
  on_fail: "fail" | "warn";
  /** How many further evaluations of this rule also failed. */
  repeats: number;
}

export interface InvariantsReport {
  configured: number;
  /** Evaluations actually performed (rules × steps, after the cap). */
  checks: number;
  /** Rules that were evaluated at least once; a rule with 0 checks proved nothing. */
  evaluated: number;
  violations: InvariantViolation[];
  violation_count: number;
  /** The cap stopped the sweep; the tail of the run is unchecked and must not read as clean. */
  exhausted: boolean;
  /** Probe failure (as opposed to a failed assertion): the invariant could not be judged. */
  error: string | null;
}

export interface InvariantState {
  config: InvariantsConfig;
  report: InvariantsReport;
  /** Per rule: the violation already recorded (so repeats can be counted onto it), if any. */
  seen: Map<string, { violation: InvariantViolation | null }>;
  /** Steps already swept, so a retried call does not double-count. */
  swept: Set<number>;
}

export function createInvariantState(config: InvariantsConfig): InvariantState {
  return {
    config,
    report: {
      configured: config.rules.length,
      checks: 0,
      evaluated: 0,
      violations: [],
      violation_count: 0,
      exhausted: false,
      error: null,
    },
    seen: new Map(),
    swept: new Set(),
  };
}

/**
 * Which rules are due at this step. Pure so the cadence can be tested without a browser:
 * `from_step` shifts the cadence anchor, so `from_step: 3, every: 2` checks steps 3, 5, 7 —
 * not 4, 6, 8, which is what a naive `step % every` would have done.
 */
export function dueRules(config: InvariantsConfig, step: number, checksSoFar: number): { due: InvariantRule[]; exhausted: boolean } {
  if (step < 1) return { due: [], exhausted: false };
  const room = config.max_checks - checksSoFar;
  if (room <= 0) return { due: [], exhausted: true };
  const candidates = config.rules.filter(
    (rule) => step >= rule.from_step && (step - rule.from_step) % rule.every === 0,
  );
  const due = candidates.slice(0, room);
  // Truncation is exhaustion too: the rules that fell off the cap were never evaluated.
  return { due, exhausted: candidates.length > due.length };
}

/**
 * Sweep the rules due at `step`. `probe` does the actual reading (page / window / HTTP) and is
 * injected so this module stays free of Playwright and of the desktop adapter.
 */
export async function sweepInvariants(
  state: InvariantState,
  step: number,
  probe: (rule: InvariantRule) => Promise<ExpectResult>,
): Promise<void> {
  if (state.swept.has(step)) return;
  state.swept.add(step);
  const { due, exhausted } = dueRules(state.config, step, state.report.checks);
  if (exhausted) state.report.exhausted = true;
  if (due.length === 0) return;
  for (const rule of due) {
    state.report.checks += 1;
    let result: ExpectResult;
    try {
      result = await probe(rule);
    } catch (error) {
      // A probe that cannot run says nothing about the product: record it, never as a pass.
      const detail = error instanceof Error ? error.message : String(error);
      state.report.error = state.report.error ?? `不变量 ${rule.id} 无法评估：${detail}`;
      continue;
    }
    const counters = state.seen.get(rule.id) ?? { violation: null };
    if (!state.seen.has(rule.id)) state.report.evaluated += 1;
    if (result.ok) {
      state.seen.set(rule.id, counters);
      continue;
    }
    state.report.violation_count += 1;
    if (counters.violation) {
      // Counted on the recorded row itself: a copy here would leave the report saying
      // "repeats: 0" for a rule that failed forty times.
      counters.violation.repeats += 1;
    } else {
      counters.violation = {
        id: rule.id,
        step,
        detail: result.detail,
        on_fail: rule.on_fail,
        repeats: 0,
      };
      state.report.violations.push(counters.violation);
    }
    state.seen.set(rule.id, counters);
  }
}

/**
 * What the invariants say about the run. A blocking violation becomes the reason the product
 * failed; everything else becomes a note, including "the sweep never ran" — the one outcome
 * that must never be mistaken for "the invariants held".
 */
export function invariantVerdict(report: InvariantsReport): { breach?: string; notes: string[] } {
  const notes: string[] = [];
  const blocking = report.violations.filter((item) => item.on_fail === "fail");
  const warned = report.violations.filter((item) => item.on_fail === "warn");
  for (const item of warned) {
    notes.push(`不变量 ${item.id} 在第 ${item.step} 步不成立：${item.detail}${item.repeats ? `（另有 ${item.repeats} 次）` : ""}`);
  }
  if (report.error) notes.push(report.error);
  if (report.exhausted) {
    notes.push(`不变量已达 max_checks=${report.checks} 上限：后续步骤没有校验，不能算作"一直成立"`);
  }
  if (report.configured > 0 && report.checks === 0) {
    notes.push("声明了不变量但一次都没校验（没有可观察的动作）；这不等于不变量成立");
  } else if (report.evaluated < report.configured) {
    const never = report.configured - report.evaluated;
    notes.push(`有 ${never} 条不变量一次都没轮到（from_step / every 或运行太短）`);
  }
  const first = blocking[0];
  if (!first) return { notes };
  const extra = blocking.length > 1 ? `等 ${blocking.length} 条` : "";
  return {
    breach: `不变量 ${first.id} 在第 ${first.step} 步被破坏${extra}：${first.detail}`,
    notes,
  };
}
