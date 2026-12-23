import type { ProbeResult, ProbeStatus, ProbeSummary } from "./types.ts";

/** Phase 0 硬门槛：任一非 pass 即不得进入 Phase 1（方案 §7）。 */
export const HARD_PROBES = new Set([
  "package_pin",
  "model_facts",
  "window_readable",
  "physical_readback",
  "foreground_binding",
  "deny_pre_dispatch",
  "app_admission",
  "e2e_min_run",
]);

export const DEPENDENT_PROBES: Array<[string, string]> = [
  ["window_readable", "窗口 UI 树可读"],
  ["app_admission", "应用准入等级"],
  ["physical_readback", "physical 动作 + 应用自报回读"],
  ["foreground_binding", "前台身份绑定（pid 集合）"],
  ["semantic_control", "semantic（UIA）对照"],
  ["deny_pre_dispatch", "拒绝层事前阻断"],
  ["signal_sampling", "event_stream 采样能力（backend_attempts）"],
  ["e2e_min_run", "端到端最小 run"],
];

export function summarize(probes: ProbeResult[]): ProbeSummary {
  const count = (status: ProbeStatus) => probes.filter((probe) => probe.status === status).length;
  const hardFailures = probes
    .filter((probe) => HARD_PROBES.has(probe.id) && probe.status !== "pass")
    .map((probe) => probe.id);
  return {
    total: probes.length,
    pass: count("pass"),
    fail: count("fail"),
    limited: count("limited"),
    blocked: count("blocked"),
    skipped: count("skipped"),
    hard_failures: hardFailures,
    passed: hardFailures.length === 0,
  };
}

export function failure(id: string, name: string, error: unknown): ProbeResult {
  return {
    id,
    name,
    level: HARD_PROBES.has(id) ? "hard" : "soft",
    status: "fail",
    evidence: { error: error instanceof Error ? error.message : String(error) },
    notes: ["probe 未执行或中断"],
  };
}
