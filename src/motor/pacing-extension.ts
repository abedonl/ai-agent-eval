import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PacingConfig } from "./profile.ts";
import { delay } from "../util/async.ts";
import { mulberry32 } from "../util/random.ts";

/**
 * Injects motor timing into computer_* calls. It cannot change what the agent decides, only how
 * fast the actions land — which is exactly the pacing ablation variable.
 * Config arrives through PI_EVAL_PACING so the extension carries no config state; the two
 * helpers it shares with the harness (seeded RNG, timer) live in src/util.
 */

export default function pacingExtension(pi: ExtensionAPI): void {
  const raw = process.env.PI_EVAL_PACING;
  if (!raw) return;
  const pacing = JSON.parse(raw) as PacingConfig;
  const random = mulberry32(pacing.seed);

  pi.on("tool_call", async (event) => {
    if (!event.toolName.startsWith("computer_")) return;
    if (pacing.action_mode === "semantic") {
      // Semantic control arm: write through UIA and spend no motor time at all.
      if (event.toolName === "computer_type") {
        const input = event.input as Record<string, unknown>;
        // replace needs a target; without one the field is focused, so plain typing still works.
        if (input.target !== undefined) input.replace = true;
        delete input.delay_ms;
      }
      return;
    }
    if (event.toolName === "computer_type") {
      const input = event.input as Record<string, unknown>;
      // Physical arm means real keystrokes: a semantic replace would skip the keyboard entirely.
      delete input.replace;
      // Background typing commits through the UIA value pattern, which has no keystroke timing.
      input.foreground = true;
      input.delay_ms = pacing.type_delay_ms;
      return;
    }
    if (event.toolName === "computer_click") {
      const [low, high] = pacing.click_hesitation_ms;
      const wait = low + random() * (high - low);
      if (wait > 0) await delay(Math.round(wait));
      return;
    }
    if (pacing.read_pause_ms > 0) await delay(pacing.read_pause_ms);
  });
}
