import { z } from "zod";

/**
 * Visual regression config (testing-gaps P1-2).
 *
 * Lives in its own module with no runtime imports so `persona/schema` can depend on it without
 * pulling in Playwright or the filesystem (the same cycle that broke the API schema).
 */

export const VisualShotSchema = z
  .object({
    id: z.string().min(1),
    /** `viewport` = what the user sees; `full_page` = whole document; `element` = one selector. */
    scope: z.enum(["viewport", "full_page", "element"]).default("viewport"),
    /** Required for `element` scope: comparing the whole page hides a broken widget in a corner. */
    selector: z.string().min(1).optional(),
    /** Selectors painted out before the shot: clocks, ads, counters that legitimately change. */
    masks: z.array(z.string().min(1)).default([]),
    /** Allowed fraction of changed pixels. 0.002 = 0.2% of the image. */
    threshold: z.number().min(0).max(1).default(0.002),
    /** Per-channel tolerance, so antialiasing is not reported as a layout change. */
    pixel_tolerance: z.number().min(0).max(1).default(0.1),
  })
  .superRefine((shot, ctx) => {
    if (shot.scope === "element" && !shot.selector) {
      ctx.addIssue({ code: "custom", path: ["selector"], message: "element 截图必须给 selector" });
    }
    if (shot.scope !== "element" && shot.selector) {
      ctx.addIssue({ code: "custom", path: ["selector"], message: "只有 element 截图接受 selector" });
    }
  });

/**
 * When to take shots. `terminal` keeps the original behaviour; adding `step` captures every
 * executed step of a fixed-step scenario as evidence. Step shots are deliberately not baselines:
 * an intermediate state is a waypoint, not a product surface someone signed off on.
 */
export const VISUAL_CAPTURE_POINTS = ["terminal", "step"] as const;
export type VisualCapturePoint = (typeof VISUAL_CAPTURE_POINTS)[number];

/**
 * Desktop evidence capture. CUA's desktop PNG is scaled and its DPI is reported as null, so it
 * cannot be a cross-machine pixel baseline. It is still useful as evidence — but only when the
 * capture settings are frozen and recorded alongside the image.
 */
export const DesktopCaptureSchema = z.object({
  max_long_edge: z.number().int().min(64).max(4096).default(1280),
  scale: z.number().min(0.05).max(1).default(1),
});

/** Shot outcomes a gate can be told to block on. */
export const VISUAL_GATE_STATUSES = ["diff", "size_mismatch", "config_changed", "new", "error"] as const;
export type VisualGateStatus = (typeof VISUAL_GATE_STATUSES)[number];

/**
 * Turning a pixel difference into a release blocker (testing-gaps P1-2 后半).
 *
 * Off by default, and deliberately narrow: a diff means "the pixels moved", which is a review
 * item, not proof the goal failed. `new` is not in the default list — the first run always
 * creates a baseline, and gating on it would fail every scenario the day it is first recorded.
 */
export const VisualGateSchema = z.object({
  enabled: z.boolean().default(false),
  on: z.array(z.enum(VISUAL_GATE_STATUSES)).min(1).default(["diff", "size_mismatch"]),
});

export const VisualConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** `record` = first run becomes the baseline; `skip` = never write one from a run. */
    on_missing_baseline: z.enum(["record", "skip"]).default("record"),
    /** Cap on stored image height; a full_page shot of a long list is not a useful baseline. */
    max_height: z.number().int().positive().max(20_000).default(4000),
    shots: z.array(VisualShotSchema).default([]),
    /** When shots are taken. Default is terminal-only so existing scenarios are unchanged. */
    at: z.array(z.enum(VISUAL_CAPTURE_POINTS)).min(1).default(["terminal"]),
    /**
     * Desktop window evidence capture. Absent = desktop stays unsupported (no image). Present =
     * take CUA window PNGs as run evidence; they are never baselines and never gate-block.
     */
    desktop_capture: DesktopCaptureSchema.optional(),
    /** Delete baselines older than `max_baseline_age_days` at the start of a run. Opt-in. */
    prune_stale: z.boolean().default(false),
    /** Optional release gate over the shot outcomes; absent means "evidence only". */
    gate: VisualGateSchema.optional(),
    /**
     * How old a baseline may be before the run says so. A baseline from six months ago compares
     * a fresh build against a page that no longer exists; the diff is real but it is measuring
     * history, not a regression.
     */
    max_baseline_age_days: z.number().int().positive().max(3650).default(90),
  })
  .superRefine((config, ctx) => {
    if (config.enabled && config.shots.length === 0) {
      ctx.addIssue({ code: "custom", path: ["shots"], message: "启用视觉回归时至少要给一张截图" });
    }
    const seen = new Set<string>();
    for (const shot of config.shots) {
      if (seen.has(shot.id)) {
        ctx.addIssue({ code: "custom", path: ["shots"], message: `截图 id 重复：${shot.id}` });
      }
      seen.add(shot.id);
    }
    // A gate that cannot block anything is a claim of enforcement that does not exist.
    if (config.gate?.enabled && config.on_missing_baseline === "skip") {
      ctx.addIssue({
        code: "custom",
        path: ["gate", "enabled"],
        message: "gate 已启用但 on_missing_baseline=skip：没有基线的截图永远不判差异，门禁会被静默绕过",
      });
    }
    // Evidence-only desktop shots must never claim enforcement: a gate over images that cannot
    // be compared would be a red light with no wiring behind it.
    if (config.desktop_capture && config.gate?.enabled && config.gate.on.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["desktop_capture"],
        message: "桌面证据截图不能作为像素门禁依据（CUA 图像缩放且 DPI 未知）；请移除 desktop_capture 或关闭 gate",
      });
    }
    if (new Set(config.at).size !== config.at.length) {
      ctx.addIssue({ code: "custom", path: ["at"], message: "截图时点重复" });
    }
  });

export type VisualShot = z.infer<typeof VisualShotSchema>;
export type VisualConfig = z.infer<typeof VisualConfigSchema>;
export type VisualGate = z.infer<typeof VisualGateSchema>;
export type DesktopCapture = z.infer<typeof DesktopCaptureSchema>;
