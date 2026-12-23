import { z } from "zod";

/**
 * Accessibility config (testing-gaps P1-3).
 *
 * Kept dependency-free on purpose: `persona/schema` imports it, and that module must not pull
 * Playwright or the filesystem in (the cycle that once broke the API schema).
 */

/** axe impact levels, weakest first. `fail_on` is a *floor*, not a list of equals. */
export const A11yImpactSchema = z.enum(["minor", "moderate", "serious", "critical"]);
export type A11yImpact = z.infer<typeof A11yImpactSchema>;

/**
 * WCAG 2.2 A/AA tags axe knows about. `wcag22a` is deliberately absent: axe ships no rule
 * tagged with it (2.2's two new A criteria are manual-only), so including it would only make
 * the config look more thorough than it is.
 */
export const DEFAULT_A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] as const;

export const A11yConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** axe rule tags. Narrowing to `wcag2a` is a valid choice; the gap list adapts to it. */
    tags: z.array(z.string().min(1)).min(1).default([...DEFAULT_A11Y_TAGS]),
    /**
     * Impact levels that count as failing. A floor: `critical` alone means a `serious` finding
     * is reported but not failing. Default is both, because those are the two a user cannot
     * work around.
     */
    fail_on: z.array(A11yImpactSchema).min(1).default(["critical", "serious"]),
    /** Restrict the scan to these selectors (empty = whole document). */
    include: z.array(z.string().min(1)).default([]),
    /** Skip these selectors — third-party widgets that cannot be fixed here. */
    exclude: z.array(z.string().min(1)).default([]),
    /** Tab through the page and check focus visibility / order. axe cannot judge this. */
    keyboard: z.boolean().default(true),
    max_tab_stops: z.number().int().min(1).max(200).default(40),
    /** Cap nodes kept per rule so one broken list does not produce a 5000-line JSON. */
    max_nodes_per_rule: z.number().int().min(1).max(500).default(20),
  })
  .superRefine((config, ctx) => {
    if (new Set(config.fail_on).size !== config.fail_on.length) {
      ctx.addIssue({ code: "custom", path: ["fail_on"], message: "fail_on 有重复级别" });
    }
    // A typo like "wcag21aa " or "WCAG2AA" silently selects zero rules, and a scan that runs
    // zero rules reports a clean pass. Reject unknown tags instead of trusting them.
    for (const tag of config.tags) {
      if (!/^(wcag\d+a{0,3}|best-practice|experimental)$/.test(tag)) {
        ctx.addIssue({
          code: "custom",
          path: ["tags"],
          message: `未知的 axe 标签：${tag}（形如 wcag2a / wcag21aa / wcag22aa / best-practice）`,
        });
      }
    }
    if (!config.tags.some((tag) => tag.startsWith("wcag"))) {
      ctx.addIssue({ code: "custom", path: ["tags"], message: "至少要选一个 wcag* 标签，否则扫描与 WCAG 无关" });
    }
  });

export type A11yConfig = z.infer<typeof A11yConfigSchema>;

export const DEFAULT_A11Y_CONFIG: A11yConfig = A11yConfigSchema.parse({});

/**
 * Effective config for a scenario.
 *
 * Web runs scan by default: the scan costs no model calls and about a second, and a feature
 * nobody switches on is a feature that reports nothing. `a11y: { enabled: false }` opts out;
 * desktop and API runs get nothing, because there is no DOM to scan.
 */
export function resolveA11yConfig(
  scenario: { a11y?: A11yConfig; platform: "desktop" | "web" },
  platform: "desktop" | "web" = scenario.platform,
): A11yConfig | null {
  if (platform !== "web") return null;
  return scenario.a11y ?? DEFAULT_A11Y_CONFIG;
}
