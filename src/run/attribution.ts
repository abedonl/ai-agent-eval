/**
 * Who is responsible for a run that did not pass.
 *
 * The three-way verdict already separates "the product failed" from "the harness failed",
 * but two of those combinations are still ambiguous to a reader: a harness `error` caused by
 * a login wall is an environment problem, not a tool bug, and an old run that only has the
 * legacy `outcome` field says nothing about who broke. This module turns the raw record into
 * one label plus a short reason, so the run list can show attribution instead of making every
 * failure look like a product defect.
 */

export type Attribution = "pass" | "product" | "harness" | "environment" | "unknown";

export interface AttributionInput {
  state?: string | null;
  outcome?: string | null;
  product_verdict?: string | null;
  harness_status?: string | null;
  harness_reason?: string | null;
  error?: string | null;
  budget_exceeded?: string | null;
  agent_claim?: string | null;
  login_wall?: { detected?: boolean; evidence?: string | null } | null;
  judge_reasons?: string[] | null;
  tool_errors?: number | null;
  trace_incomplete?: boolean | null;
  steps?: number | null;
}

export interface AttributionResult {
  kind: Attribution;
  /** One sentence a reader can act on; shown as the label's tooltip. */
  reason: string;
}

/** Text the product's own login gate leaves behind, including captcha walls. */
const ENV_SIGNAL = /需要登录|请先登录|登录后|未登录|注册后|验证码|captcha|sign in|log in|connection error|连接中断|ECONNREFUSED|network error/i;

/** A stop the harness itself could not get past. */
const HARNESS_REASON = /max_steps|max_minutes|budget|abort|timeout|超时|窗口.*(closed|released)|ref|foreground|浏览器尚未启动|observation is no longer current/i;

export function attributeRun(input: AttributionInput): AttributionResult {
  const state = input.state ?? "";
  if (state === "achieved" || input.outcome === "achieved") {
    return { kind: "pass", reason: "目标达成" };
  }

  const evidence = [
    input.harness_reason,
    input.error,
    input.login_wall?.evidence,
    ...(input.judge_reasons ?? []),
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" · ");

  if (input.login_wall?.detected) {
    return { kind: "environment", reason: "被登录墙挡住，产品行为未验证" };
  }
  // The gate sometimes shows up only in the judge's evidence (a captcha dialog, a login popup)
  // and never reaches `login_wall`; treat those as the same precondition gap.
  if (state !== "achieved" && ENV_SIGNAL.test(evidence)) {
    return { kind: "environment", reason: "登录 / 验证码 / 连接中断，未验证到产品行为" };
  }

  const toolErrors = input.tool_errors ?? 0;
  const steps = input.steps ?? 0;
  const harnessField = input.harness_status ?? "";
  const verdict = input.product_verdict ?? "";

  if (harnessField === "error" || harnessField === "abandoned") {
    return { kind: "harness", reason: `测评侧未跑完：${input.harness_reason ?? harnessField}` };
  }
  if (HARNESS_REASON.test(evidence)) {
    return { kind: "harness", reason: "工具报错或步数耗尽，结论不可用" };
  }
  if (input.trace_incomplete) {
    return { kind: "harness", reason: "轨迹不完整，判定缺少证据链" };
  }

  if (verdict === "pass") return { kind: "pass", reason: "目标达成" };
  if (verdict === "fail") {
    // A clean run that only touched the product. Heavy tool noise means the path itself was
    // unreliable, so the verdict is reported but flagged rather than asserted.
    if (toolErrors >= 5 && steps >= 30) {
      return { kind: "unknown", reason: `判定失败，但过程中 ${toolErrors} 次工具报错，建议复跑` };
    }
    return { kind: "product", reason: "agent 正常完成，产品未满足判定条件" };
  }

  // Legacy records: only `outcome` exists, so attribution has to lean on the counters.
  const legacy = input.outcome ?? "";
  if (legacy === "error") return { kind: "harness", reason: "执行中断，没有产生产品观察" };
  if (legacy === "abandoned") {
    if (input.budget_exceeded) return { kind: "harness", reason: `测评侧停在上限：${input.budget_exceeded}` };
    if (toolErrors >= 8) return { kind: "harness", reason: `跑完前停住，期间 ${toolErrors} 次工具报错` };
    return { kind: "unknown", reason: "旧记录未写测评状态，无法归因" };
  }
  if (legacy === "false_success" || legacy === "not_achieved") {
    if (toolErrors >= 8 && (input.trace_incomplete || steps >= 30)) {
      return { kind: "unknown", reason: `判定失败，但过程中 ${toolErrors} 次工具报错，建议复跑` };
    }
    return { kind: "product", reason: "产品未满足判定条件" };
  }
  return { kind: "unknown", reason: "缺少判定信息" };
}
