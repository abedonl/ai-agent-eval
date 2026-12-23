import { readFile } from "node:fs/promises";
import path from "node:path";
import { walkFiles } from "../util/walk.ts";

/**
 * JUnit XML reporter (testing-gaps P0-5): turns finished runs into the format
 * Jenkins / GitLab / Azure / GitHub test reporters already understand.
 *
 * Mapping is deliberately conservative:
 * - product_verdict=fail        -> <failure>  (the product did something wrong)
 * - harness_status=error        -> <error>    (the harness broke; not a product signal)
 * - product_verdict=unknown     -> <skipped>  (inconclusive, e.g. timeout or flaky batch)
 *
 * A run whose harness died must never be reported as a passed test, which is why
 * `harness_status` wins over `product_verdict`.
 */

export type ProductVerdict = "pass" | "fail" | "unknown";
export type HarnessStatus = "completed" | "abandoned" | "error";

export interface JunitCase {
  scenario_id: string;
  app: string;
  run_id: string;
  /** 0-based position inside a --repeat batch. */
  run_index: number;
  repeat_total: number;
  product_verdict: ProductVerdict;
  harness_status: HarnessStatus;
  agent_claim: string;
  flake_class?: string;
  oracle: string;
  duration_ms: number;
  started_at: string;
  harness_version?: string;
  /** One line per failed assertion, already human readable. */
  failed: string[];
  /** Harness error message or a short agent quote, used as the failure body. */
  detail?: string;
  /** Why the harness stopped short (budget, URL detour, blocked input); shown on skipped cases. */
  harness_reason?: string;
  dir: string;
}

export interface JunitCounts {
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
}

function escapeXml(value: string): string {
  // XML 1.0 forbids most control characters outright; strip them before escaping.
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function attr(name: string, value: string | number | undefined): string {
  if (value === undefined) return "";
  return ` ${name}="${escapeXml(String(value))}"`;
}

function seconds(ms: number): string {
  const value = Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
  return value.toFixed(3);
}

function outcomeOf(c: JunitCase): "failure" | "error" | "skipped" | "pass" {
  if (c.harness_status === "error") return "error";
  if (c.product_verdict === "fail") return "failure";
  if (c.product_verdict === "unknown" || c.harness_status !== "completed") return "skipped";
  return "pass";
}

export function countJunit(cases: JunitCase[]): JunitCounts {
  const counts: JunitCounts = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  for (const item of cases) {
    counts.tests += 1;
    const outcome = outcomeOf(item);
    if (outcome === "failure") counts.failures += 1;
    else if (outcome === "error") counts.errors += 1;
    else if (outcome === "skipped") counts.skipped += 1;
  }
  return counts;
}

function caseBody(c: JunitCase): string {
  const parts: string[] = [];
  const outcome = outcomeOf(c);
  const lines = [
    ...c.failed,
    ...(c.detail ? [c.detail] : []),
    `run: ${c.run_id}`,
    `dir: ${c.dir}`,
    `agent_claim: ${c.agent_claim}`,
  ];
  const body = escapeXml(lines.join("\n"));
  if (outcome === "failure") {
    const message = c.failed[0] ?? "product verdict: fail";
    parts.push(`      <failure${attr("message", message)}${attr("type", "assertion")}>${body}</failure>`);
  } else if (outcome === "error") {
    parts.push(`      <error${attr("message", c.detail ?? "harness error")}${attr("type", "harness")}>${body}</error>`);
  } else if (outcome === "skipped") {
    // Prefer the specific harness attribution (URL detour, blocked input, judge outage) over the
    // generic bucket so a reviewer sees *why* the run stopped short, not just that it did.
    const reason = c.harness_reason
      ?? (c.harness_status === "abandoned" ? "abandoned (time/budget)" : "inconclusive");
    parts.push(`      <skipped${attr("message", reason)}/>`);
  }
  parts.push(`      <system-out>${body}</system-out>`);
  return parts.join("\n");
}

/**
 * Deterministic XML: groups by scenario, then orders cases by start time, so a
 * diff between two CI runs only shows real changes instead of file-walk order.
 */
export function buildJunitXml(cases: JunitCase[], options: { name?: string } = {}): string {
  const groups = new Map<string, JunitCase[]>();
  for (const item of cases) {
    const key = item.scenario_id;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const suites = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([scenarioId, items]) => {
      const ordered = [...items].sort((a, b) => a.started_at.localeCompare(b.started_at) || a.run_index - b.run_index);
      const counts = countJunit(ordered);
      const time = ordered.reduce((sum, item) => sum + (item.duration_ms || 0), 0);
      const first = ordered[0]!;
      const properties = [
        ["app", first.app],
        ["oracle", first.oracle],
        ["harness_version", first.harness_version ?? ""],
        ["repeat_total", first.repeat_total > 1 ? String(first.repeat_total) : ""],
        ["flake_class", first.flake_class ?? ""],
      ].filter(([, value]) => value !== "");
      const casesXml = ordered.map((item) => {
        const name = item.repeat_total > 1 ? `${item.scenario_id}#${item.run_index + 1}` : item.scenario_id;
        return [
          `    <testcase${attr("name", name)}${attr("classname", item.app)}${attr("time", seconds(item.duration_ms))}>`,
          caseBody(item),
          "    </testcase>",
        ].join("\n");
      });
      return [
        `  <testsuite${attr("name", scenarioId)}${attr("tests", counts.tests)}${attr("failures", counts.failures)}` +
          `${attr("errors", counts.errors)}${attr("skipped", counts.skipped)}${attr("time", seconds(time))}>`,
        "    <properties>",
        ...properties.map(([key, value]) => `      <property${attr("name", key)}${attr("value", value)}/>`),
        "    </properties>",
        ...casesXml,
        "  </testsuite>",
      ].join("\n");
    });

  const totals = countJunit(cases);
  const totalTime = cases.reduce((sum, item) => sum + (item.duration_ms || 0), 0);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${attr("name", options.name ?? "pi-eval")}${attr("tests", totals.tests)}${attr("failures", totals.failures)}` +
      `${attr("errors", totals.errors)}${attr("skipped", totals.skipped)}${attr("time", seconds(totalTime))}>`,
    ...suites,
    "</testsuites>",
    "",
  ].join("\n");
}

function deriveVerdict(raw: Record<string, unknown>): ProductVerdict {
  if (raw.product_verdict === "pass" || raw.product_verdict === "fail" || raw.product_verdict === "unknown") {
    return raw.product_verdict;
  }
  // Legacy run.json (before the verdict split) only has `outcome`.
  const outcome = String(raw.outcome ?? "");
  if (outcome === "achieved") return "pass";
  if (outcome === "false_success") return "fail";
  return "unknown";
}

function deriveHarness(raw: Record<string, unknown>): HarnessStatus {
  if (raw.harness_status === "completed" || raw.harness_status === "abandoned" || raw.harness_status === "error") {
    return raw.harness_status;
  }
  const outcome = String(raw.outcome ?? "");
  if (outcome === "error") return "error";
  if (outcome === "abandoned") return "abandoned";
  return "completed";
}

export function toJunitCase(raw: Record<string, unknown>, dir: string): JunitCase {
  // `dir` may be either the run directory or the run.json inside it.
  const runDir = dir.endsWith("run.json") ? path.dirname(dir) : dir;
  const scenario = (raw.scenario ?? {}) as Record<string, unknown>;
  const failedExpects = ((raw.expect ?? []) as Array<Record<string, unknown>>)
    .filter((item) => item.ok !== true)
    .map((item) => {
      const type = String(item.type ?? "assert");
      const detail = String(item.detail ?? "");
      // `signal` details already start with the type; don't print "signal: signal ...".
      return detail.startsWith(type) ? detail : `${type}: ${detail}`;
    });
  // API contract runs decide per case and declare no `expect`; without this their failures
  // would reach JUnit as an empty <failure> body, which reads like "nothing was wrong".
  const failedCases = ((raw.api_cases ?? []) as Array<Record<string, unknown>>)
    .filter((item) => item.ok !== true)
    .map((item) => `${String(item.id ?? "case")}: ${String(item.detail ?? "")}`);
  const failed = [...failedExpects, ...failedCases];
  const agentFinal = typeof raw.agent_final_text === "string" ? raw.agent_final_text.trim() : "";
  const harnessError = typeof raw.error === "string" ? raw.error : "";
  const detail = harnessError || (failed.length === 0 && agentFinal ? agentFinal.slice(0, 500) : "");
  return {
    scenario_id: String(scenario.id ?? path.basename(runDir)),
    app: String(raw.app ?? "unknown"),
    run_id: String(raw.run_id ?? path.basename(dir)),
    run_index: Number(raw.repeat_index ?? 0) || 0,
    repeat_total: Number(raw.repeat_total ?? 1) || 1,
    product_verdict: deriveVerdict(raw),
    harness_status: deriveHarness(raw),
    agent_claim: String(raw.agent_claim ?? "none"),
    flake_class: typeof raw.flake_class === "string" ? raw.flake_class : undefined,
    oracle: String(raw.oracle ?? raw.oracle_source ?? "unknown"),
    duration_ms: Number(raw.duration_ms ?? 0) || 0,
    started_at: String(raw.started_at ?? ""),
    harness_version: typeof raw.harness_version === "string" ? raw.harness_version : undefined,
    failed,
    detail,
    harness_reason: typeof raw.harness_reason === "string" && raw.harness_reason ? raw.harness_reason : undefined,
    dir: runDir,
  };
}

/** Reads every run.json under the given roots; a root may also be a single run.json. */
export async function collectJunitCases(roots: string[]): Promise<JunitCase[]> {
  const files: string[] = [];
  for (const root of roots) {
    if (root.endsWith("run.json")) files.push(root);
    else files.push(...(await walkFiles(root, "run.json", { maxDepth: 12, skip: new Set(["node_modules"]) })));
  }
  const seen = new Set<string>();
  const cases: JunitCase[] = [];
  for (const file of files.sort()) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    } catch {
      continue;
    }
    const key = `${String(raw.run_id ?? "")}|${file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cases.push(toJunitCase(raw, file));
  }
  return cases;
}
