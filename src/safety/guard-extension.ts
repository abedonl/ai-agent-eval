import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gateToolCall, readSafetyContext } from "./context.ts";

/**
 * Pre-dispatch guardrail for the agent path.
 *
 * Refuses an irreversible interaction before the product sees it, and appends the decision to a
 * per-run JSONL log. Environment contract, set by `runExplore` before the session starts:
 *
 *   PI_EVAL_SAFETY_CTX   policy + current ref → label map (rewritten on every observation)
 *   PI_EVAL_SAFETY_LOG   append-only decision log, read back into run.json
 *
 * Reads are not logged: they cannot change anything, and a log that lists fifty observations
 * per run hides the one line that matters.
 */
export default function safetyGuard(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    const ctxFile = process.env.PI_EVAL_SAFETY_CTX;
    const logFile = process.env.PI_EVAL_SAFETY_LOG;
    if (!ctxFile || !logFile) return;
    const context = readSafetyContext(ctxFile);
    if (!context) return;
    const args = (event.input ?? {}) as Record<string, unknown>;
    const result = gateToolCall({
      tool: event.toolName,
      args,
      platform: context.platform,
      context,
      allowIrreversible: process.env.PI_EVAL_ALLOW_IRREVERSIBLE === "1",
    });
    if (!result.record.action) return;
    try {
      appendFileSync(logFile, `${JSON.stringify(result.record)}\n`, "utf8");
    } catch {
      // A lost evidence line must not turn into a lost run; the block below still holds.
    }
    if (result.block) return { block: true, reason: result.reason };
    return undefined;
  });
}
