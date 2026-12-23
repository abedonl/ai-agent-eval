import { z } from "zod";

/**
 * Fault injection (testing-gaps P1-10).
 *
 * The point is not "we can return 500" — it is "the run survives a 500 the way a user would".
 * Dependency-free: `persona/schema` imports this.
 */

export const FaultActionSchema = z.enum(["delay", "status", "abort", "offline"]);
export type FaultAction = z.infer<typeof FaultActionSchema>;

export const FaultRuleSchema = z
  .object({
    /** Stable label used in hits/unmatched reporting; defaults to `<action>:<match>`. */
    id: z.string().min(1).optional(),
    /** Glob over the full URL: `**​/api/orders*`, or a literal prefix with `*`. */
    match: z.string().min(2),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).optional(),
    action: FaultActionSchema,
    /** `delay`: added latency before the request goes through. */
    delay_ms: z.number().int().min(1).max(120_000).optional(),
    /** `status`: the status code returned instead of the real response. */
    status: z.number().int().min(100).max(599).optional(),
    body: z.string().optional(),
    content_type: z.string().min(1).optional(),
    /** Only the first N matches are faulted; later ones go through. Omitted = every match. */
    times: z.number().int().min(1).max(1000).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.action === "delay") {
      if (rule.delay_ms === undefined) {
        ctx.addIssue({ code: "custom", path: ["delay_ms"], message: "action: delay 需要 delay_ms，否则这条规则不会改变任何东西" });
      }
      if (rule.status !== undefined) {
        ctx.addIssue({ code: "custom", path: ["status"], message: "action: delay 不接受 status；要改状态码请用 action: status" });
      }
    }
    if (rule.action === "status") {
      if (rule.status === undefined) {
        ctx.addIssue({ code: "custom", path: ["status"], message: "action: status 需要 status（例如 500）" });
      }
      if (rule.delay_ms !== undefined) {
        ctx.addIssue({ code: "custom", path: ["delay_ms"], message: "action: status 不接受 delay_ms；要延迟请用 action: delay 或两条规则" });
      }
    }
    if ((rule.action === "abort" || rule.action === "offline") && (rule.status !== undefined || rule.delay_ms !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["action"], message: `action: ${rule.action} 直接断开请求，不接受 status/delay_ms` });
    }
    if (rule.body !== undefined && rule.action !== "status") {
      ctx.addIssue({ code: "custom", path: ["body"], message: "只有 action: status 的响应体才会被使用" });
    }
  });

export type FaultRule = z.infer<typeof FaultRuleSchema>;

export const FaultsSchema = z.array(FaultRuleSchema).default([]);

export function faultRuleId(rule: FaultRule): string {
  return rule.id ?? `${rule.action}:${rule.match}`;
}

/**
 * Web only: there is no HTTP route to intercept for a desktop program, and a rule that silently
 * does nothing is worse than a scenario that fails to parse.
 */
export function resolveFaults(
  scenario: { faults: FaultRule[]; platform: "desktop" | "web" },
  platform: "desktop" | "web" = scenario.platform,
): FaultRule[] {
  if (platform !== "web") return [];
  return scenario.faults;
}
