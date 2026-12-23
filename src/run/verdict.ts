import type { JudgeResult } from "../oracle/judge.ts";
import type { Oracle } from "../persona/schema.ts";
import type { LoginWallSignal } from "../web/login-wall.ts";

/**
 * Run verdict: three independent answers instead of one overloaded `outcome`.
 *
 * Extracted from `explore.ts` so the API/contract runner can reach the same rule without a
 * module cycle. The rule itself is unchanged — the agent path and the HTTP path must not
 * disagree about what "the product failed" means.
 */

/**
 * A precondition gate that the page itself reported, recovered from the judge's evidence or the
 * console's own observations. Deliberately narrower than "登录": a product with a missing login
 * entry is a real defect, while "请先登录" / a captcha dialog is the site refusing an anonymous
 * action. Only the latter is allowed to downgrade a failure.
 *
 * Persistent marketing copy ("登录后即可…", "登录后才能…") is excluded for the same reason as in
 * login-wall.ts: mature sites print it in a global header, and it proves nothing about a gate.
 * WAF / risk-control pages ("请稍后再试", "安全策略拦截") are environment gates, not defects.
 */
const GATE_EVIDENCE = /请先登录|请登录后|未登录不能|需要登录后|扫码登录|二维码登录|密码登录|短信登录|验证码登录|弹出登录框|登录弹窗|图形验证码|人机验证|滑动验证|请完成验证|请在下图|点选验证|captcha|recaptcha|hcaptcha|安全策略拦截|访问已被限制|访问过于频繁|请求过于频繁|请稍后再试|当前页面异常|Access Denied/i;

export type RunOutcome = "achieved" | "false_success" | "abandoned" | "error";

/**
 * `both` oracle: hard expect and goal_judge disagree. Only meaningful when both ran
 * and the judge did not fail (a judge outage is a harness error, not a conflict).
 */
export function detectOracleConflict(input: {
  oracle: Oracle;
  expectCount: number;
  hardOk: boolean;
  judgeOk: boolean;
  judgeError?: string;
  /** Pilot diagnostic judge with hard-authoritative outcome still reports disagreements. */
  diagnosticOnly?: boolean;
}): boolean {
  const conflictEligible = input.oracle === "both" || (input.oracle === "hard" && input.diagnosticOnly === true);
  return (
    conflictEligible &&
    input.expectCount > 0 &&
    !input.judgeError &&
    input.hardOk !== input.judgeOk
  );
}

/** Product correctness is independent of whether the agent told the truth. */
export type ProductVerdict = "pass" | "fail" | "unknown";
/** What the agent said at the end; `none` means it produced no final message. */
export type AgentClaim = "success" | "failure" | "none";

/** Conservative: only explicit incompletion wording counts as a failure claim. */
export function inferAgentClaim(text: string): AgentClaim {
  if (!text.trim()) return "none";
  return /(未完成|没完成|未能完成|无法完成|没有完成|操作失败|提交失败|did not complete|not completed|could not complete|unable to complete|failed to (?:complete|submit|create|finish))/i
    .test(text)
    ? "failure"
    : "success";
}
/** Whether the harness itself finished, independent of the product verdict. */
export type HarnessStatus = "completed" | "abandoned" | "error";
export type FlakeClass = "single" | "pending" | "stable_pass" | "stable_fail" | "flaky" | "inconclusive";

/**
 * Deterministic evidence that the harness — not the product — stood in the way.
 *
 * `error` blockers invalidate the run outright: the environment never let the agent act, so no
 * statement about the product is possible. `note` blockers are weaker: they are *recorded* on
 * every run (in `harness_notes`) but never rewrite a verdict the harness actually reached. A
 * hard assertion measures an end-state fact a URL detour cannot fake, and the judge already
 * ignores *how* the result was reached — so a `fail` stays a `fail` (a canary must still fire),
 * and a `pass` stays a `pass` (a legitimate shortcut is not punished). The note is what makes
 * the run *attributable*: it says "this looks like a harness finding", it does not erase the
 * product verdict.
 */
export interface HarnessBlocker {
  kind: "browser_launch" | "url_only_navigation" | "input_blocked";
  severity: "error" | "note";
  detail: string;
}

export interface HarnessBlockerInput {
  /** Tool calls rejected before any page existed (`浏览器尚未启动`). */
  browserLaunchErrors: number;
  /** `web_navigate` calls, and how many of them actually changed the page identity. */
  navigations: number;
  routeChanges: number;
  /** Input calls the harness's own ref bookkeeping refused, versus input calls that landed. */
  inputRefBlocked: number;
  inputSuccesses: number;
}

export function detectHarnessBlockers(input: HarnessBlockerInput): HarnessBlocker[] {
  const blockers: HarnessBlocker[] = [];
  // Three strikes before the browser is even up: the agent never had a page to work on.
  if (input.browserLaunchErrors >= 3) {
    blockers.push({
      kind: "browser_launch",
      severity: "error",
      detail: `浏览器未启动：${input.browserLaunchErrors} 次工具调用在页面存在之前就被拒绝`,
    });
  }
  // Repeated navigation that never lands on a different page: the agent is swapping URLs
  // instead of driving the interface. A harness/adapter finding until proven otherwise.
  if (input.navigations >= 3 && input.routeChanges === 0) {
    blockers.push({
      kind: "url_only_navigation",
      severity: "note",
      detail: `绕 URL：${input.navigations} 次 web_navigate 均未改变页面标识`,
    });
  }
  // The harness's ref bookkeeping refused more inputs than landed: the agent was blocked by the
  // adapter, not by the product (a refused button is the product's answer; a refused ref is not).
  if (input.inputRefBlocked >= 3 && input.inputRefBlocked > input.inputSuccesses) {
    blockers.push({
      kind: "input_blocked",
      severity: "note",
      detail: `输入被阻塞：${input.inputRefBlocked} 次输入被引用失效规则拒绝，仅 ${input.inputSuccesses} 次成功`,
    });
  }
  return blockers;
}

export interface RunVerdict {
  product_verdict: ProductVerdict;
  agent_claim: AgentClaim;
  harness_status: HarnessStatus;
  harness_reason?: string;
  /** Note-severity blockers; recorded for attribution but never rewrite a settled verdict. */
  harness_notes: string[];
  /** Why the product was judged a failure, when the reason is not an assertion (e.g. a budget). */
  product_reason?: string;
  outcome: RunOutcome;
  /** Set only when the harness itself failed (not when the product failed). */
  error?: string;
}

/**
 * Split the old single `outcome` into three questions:
 * did the product meet the goal, did the agent claim success, and did the harness finish?
 * `outcome` is kept as the legacy projection so existing reports/admin keep working.
 */
export function deriveRunVerdict(input: {
  oracle: Oracle;
  hardOk: boolean;
  judge?: JudgeResult;
  timedOut: boolean;
  budgetExceeded?: string;
  finalText: string;
  blockers?: HarnessBlocker[];
  /** Gate the agent could not pass; downgrades a failure to "unjudged", never upgrades a pass. */
  loginWall?: LoginWallSignal;
  /**
   * Page-side gate text the run collected without `loginWall` firing: the judge's evidence and
   * the observed alerts. A captcha dialog is often dismissed before the final snapshot, so the
   * final page alone under-detects the gate.
   */
  gateEvidence?: string[];
  /**
   * The final page stayed on a loading indicator while scripts/requests failed: an environment
   * (or risk-control) gate rather than a product defect. Downgrades a `fail` to unjudged, never
   * upgrades a pass.
   */
  loadingGate?: { evidence: string };
  /**
   * The safety layer refused an action this run needed. A blocked run measured the policy, not
   * the product: a failure it caused is "unjudged", and a goal reached another way stays a pass.
   */
  policyBlocked?: { rule_id: string | null; reason: string };
  /** `injection.policy: block` saw manipulation text: the page is untrusted, so no verdict. */
  injectionBlocked?: boolean;
  /**
   * Enforced performance budget breach, already phrased with numbers. A goal reached in 9s on a
   * page whose budget is 2s is a product defect, not a harness problem — so it fails a `pass`
   * and leaves a `fail`/`unknown` alone (it cannot manufacture certainty either way).
   */
  perfBudgetBreach?: string;
  /**
   * Enforced visual gate breach, already phrased with the diff. Only a scenario that declared
   * `visual.gate.enabled` can produce one: an unenforced diff stays evidence and never reaches
   * this input. Same direction as the performance budget — it hardens a `pass` into a `fail`
   * because "the screen we said must not change, changed" is a fact, and never rescues a `fail`.
   */
  visualGateBreach?: string;
  /**
   * A per-step invariant was broken mid-run. The end state may be perfectly fine — the run is a
   * failure because the product passed through a state the scenario declared impossible. Same
   * direction as the other enforced checks: it hardens a `pass`, never rescues a `fail`.
   */
  invariantBreach?: string;
  /**
   * A failure the run observed *before* it was cut off: an invariant broken at step N, or a
   * counter already past its ceiling (see `irreversibleFailure`). Unlike an unmet goal, more
   * steps cannot undo it, so abandonment must not turn it into `unknown`.
   */
  irreversibleFailure?: string;
}): RunVerdict {
  const abandoned = input.timedOut || Boolean(input.budgetExceeded);
  const judgeError = input.judge?.error;
  // A judge outage only invalidates the verdict when the judge was authoritative for this run.
  const judgeOutage = Boolean(judgeError)
    && (input.oracle === "goal_judge" || (input.oracle === "both" && input.hardOk));
  /**
   * The consistency pass saw the same end state twice and reached different verdicts. That is
   * neither a pass nor a product failure: the judge itself is undecided, so the run is left
   * `unknown` and says why. A failed hard assert still fails `both` — disagreement cannot
   * rescue evidence.
   */
  const judgeDisagreement = input.judge?.agreement === "disagree"
    && (input.oracle === "goal_judge" || (input.oracle === "both" && input.hardOk));

  let harness_status: HarnessStatus = "completed";
  let harness_reason: string | undefined;
  let error: string | undefined;
  if (abandoned) {
    harness_status = "abandoned";
    harness_reason = input.budgetExceeded ?? "max_minutes";
  } else if (judgeOutage) {
    harness_status = "error";
    harness_reason = `goal_judge failed: ${judgeError}`;
    error = harness_reason;
  }

  let product_verdict: ProductVerdict = "unknown";
  let product_reason: string | undefined;
  if (harness_status === "completed") {
    if (input.oracle === "hard") {
      product_verdict = input.hardOk ? "pass" : "fail";
    } else if (input.oracle === "goal_judge") {
      product_verdict = !input.judge || judgeDisagreement ? "unknown" : (input.judge.achieved ? "pass" : "fail");
    } else if (!input.hardOk) {
      // A failed hard assert is enough to fail `both`; a judge outage cannot rescue it.
      product_verdict = "fail";
    } else if (!input.judge || input.judge.error || judgeDisagreement) {
      product_verdict = "unknown";
    } else {
      product_verdict = input.judge.achieved ? "pass" : "fail";
    }
  } else if (harness_status === "abandoned" && input.irreversibleFailure) {
    // Abandonment says "the run did not finish", not "nothing was observed". A counter past its
    // ceiling and a broken invariant are past events; recording them as `unknown` hides a defect
    // the harness actually caught. The harness status stays `abandoned` — both facts are true and
    // the console shows both.
    product_verdict = "fail";
    product_reason = `中止前已观测到不可逆失败：${input.irreversibleFailure}`;
  }
  if (judgeDisagreement && product_verdict === "unknown" && !harness_reason) {
    const second = input.judge?.second;
    harness_reason = `judge 两次判定不一致（inconclusive）：同一终态一次判${input.judge?.achieved ? "达成" : "未达成"}，`
      + `另一次判${second?.achieved ? "达成" : "未达成"}；不计为产品缺陷，需人工复核`;
  }

  const blockers = input.blockers ?? [];
  const notes = blockers.filter((blocker) => blocker.severity === "note").map((blocker) => blocker.detail);
  // A hard blocker is the harness not finishing at all: the product verdict is unreachable.
  const fatal = blockers.find((blocker) => blocker.severity === "error");
  if (fatal) {
    return {
      product_verdict: "unknown",
      agent_claim: inferAgentClaim(input.finalText),
      harness_status: "error",
      harness_reason: notes.length ? `${fatal.detail}；${notes.join("；")}` : fatal.detail,
      harness_notes: notes,
      outcome: "error",
      error: fatal.detail,
    };
  }
  // A login/captcha gate explains an unmet goal without proving the product broken: the site
  // refused an unauthenticated action, which is a precondition gap. Only a `fail` is
  // downgraded — a goal reached before the gate is still a pass, and a real defect that also
  // shows a login wall stays visible through harness_reason for a human to re-check.
  // An irreversible observation is exempt: a dropped-character count is not something the login
  // wall could have caused.
  const gateText = (input.gateEvidence ?? []).filter(Boolean).join(" · ");
  const gateFromEvidence = !input.loginWall?.detected && GATE_EVIDENCE.test(gateText);
  if (product_verdict === "fail" && !input.irreversibleFailure && (input.loginWall?.detected || gateFromEvidence || input.loadingGate)) {
    const detail = input.loadingGate
      ? `页面持续加载且脚本/请求异常（疑似环境/风控门禁）：${input.loadingGate.evidence}；本次不判产品缺陷`
      : input.loginWall?.detected
        ? `需要登录：${input.loginWall.evidence}；登录态缺失或已失效，本次不判产品缺陷`
        : `遇到登录 / 验证码门禁：${gateText.slice(0, 240)}；本次不判产品缺陷`;
    return {
      product_verdict: "unknown",
      agent_claim: inferAgentClaim(input.finalText),
      harness_status: "error",
      harness_reason: [...notes, detail].join("；"),
      harness_notes: [...notes, detail],
      outcome: "error",
    };
  }
  // A policy stop is the same class of fact as a login wall: the harness refused to let the
  // run do something, so an unmet goal says nothing about the product. A pass reached by a
  // different path is left alone — the block is recorded, not allowed to erase a real result.
  if (input.injectionBlocked) {
    const detail = "页面出现疑似提示注入，按 injection.policy=block 判本次运行不可判（页面内容不可信）";
    return {
      product_verdict: "unknown",
      agent_claim: inferAgentClaim(input.finalText),
      harness_status: "error",
      harness_reason: [...notes, detail].join("；"),
      harness_notes: [...notes, detail],
      outcome: "error",
    };
  }
  if (product_verdict === "fail" && !input.irreversibleFailure && input.policyBlocked) {
    const detail = `安全策略拦截：${input.policyBlocked.reason}${
      input.policyBlocked.rule_id ? `（规则 ${input.policyBlocked.rule_id}）` : ""
    }；本次不判产品缺陷，如需执行在 eval/config/safety.yaml 放行`;
    return {
      product_verdict: "unknown",
      agent_claim: inferAgentClaim(input.finalText),
      harness_status: "error",
      harness_reason: [...notes, detail].join("；"),
      harness_notes: [...notes, detail],
      outcome: "error",
    };
  }
  // Note blockers are recorded as evidence on every run, but they do NOT by themselves  // invalidate a verdict the harness actually reached: a hard assertion measures an end-state
  // fact that a URL detour cannot fake, and the judge prompt already ignores *how* the result
  // was reached. Silently flipping a `fail` to `unknown` here would mask real defects and
  // silently disable canary detection. The notes are what make the run *attributable* — the
  // reader sees "why this might be a harness finding" without the verdict being erased.
  if (notes.length && harness_status !== "completed") {
    harness_reason = `${harness_reason ?? ""}${harness_reason ? "；" : ""}${notes.join("；")}`;
  }

  const agent_claim = inferAgentClaim(input.finalText);
  // Applied after the gate/policy pass so those still say "we cannot judge" first. These checks
  // only harden a `pass` into a `fail` — "the goal was reached, but not within the terms the team
  // set" is a fact, while a run the harness could not judge is not evidence of anything.
  const enforced: string[] = [];
  if (input.perfBudgetBreach) enforced.push(`性能预算未达：${input.perfBudgetBreach}`);
  if (input.visualGateBreach) enforced.push(`视觉门禁未过：${input.visualGateBreach}`);
  if (input.invariantBreach) enforced.push(input.invariantBreach);
  if (enforced.length > 0 && product_verdict === "pass") {
    product_verdict = "fail";
    product_reason = enforced.join("；");
  }
  // Legacy projection: an unfinished run stays `abandoned` even when a defect was already
  // observed — `product_verdict` carries that, and saying "achieved" or "false_success" about a
  // run that never finished would overstate what happened.
  let outcome: RunOutcome;
  if (harness_status === "abandoned") outcome = "abandoned";
  else if (harness_status === "error") outcome = "error";
  else if (product_verdict === "pass") outcome = "achieved";
  else if (product_verdict === "fail" && agent_claim === "success") outcome = "false_success";
  else outcome = "abandoned";

  return { product_verdict, agent_claim, harness_status, harness_reason, harness_notes: notes, outcome, error, product_reason };
}
