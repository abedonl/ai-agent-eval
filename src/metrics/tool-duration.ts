import { readFile } from "node:fs/promises";

/**
 * Tool-level wall-clock time from trace.jsonl receipts.
 *
 * `env_ms` / `agent_ms` split the run at the process boundary, but the agent half is still a
 * black box: model thinking, tool execution, oracle/judge and file writes are all mixed together.
 * Every tool call writes a `receipt` line with its own `duration_ms`, so we can attribute the
 * tool portion without instrumenting the agent loop itself.
 *
 * What remains in `unattributed_ms` is model inference + session setup + oracle/judge + disk
 * writes. It is an upper bound on "model thinking", not a measurement of it.
 */

export interface ToolDurationStat {
  tool: string;
  calls: number;
  total_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

export interface ToolDurationSummary {
  /** Number of receipt lines with a usable duration. */
  n: number;
  total_ms: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
  agent_ms: number;
  /** Fraction of agent_ms spent inside tool calls. 0 when agent_ms is unknown. */
  share_of_agent: number;
  /** agent_ms minus tool time; includes model inference and harness work. */
  unattributed_ms: number;
  by_tool: ToolDurationStat[];
}

function nearestRank(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function stat(tool: string, values: number[]): ToolDurationStat {
  return {
    tool,
    calls: values.length,
    total_ms: Math.round(values.reduce((sum, value) => sum + value, 0)),
    p50_ms: Math.round(nearestRank(values, 0.5)),
    p95_ms: Math.round(nearestRank(values, 0.95)),
    max_ms: Math.round(Math.max(...values)),
  };
}

export function emptyToolDuration(agentMs: number): ToolDurationSummary {
  return {
    n: 0,
    total_ms: 0,
    p50_ms: 0,
    p95_ms: 0,
    max_ms: 0,
    agent_ms: Math.max(0, agentMs),
    share_of_agent: 0,
    unattributed_ms: Math.max(0, agentMs),
    by_tool: [],
  };
}

/** Pure function over parsed trace lines, exposed for tests. */
export function summarizeReceipts(
  lines: Array<{ type?: string; payload?: { tool?: string; duration_ms?: number } }>,
  agentMs: number,
): ToolDurationSummary {
  const byTool = new Map<string, number[]>();
  const all: number[] = [];
  for (const line of lines) {
    if (line.type !== "receipt") continue;
    const tool = line.payload?.tool;
    const ms = line.payload?.duration_ms;
    if (!tool || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) continue;
    if (ms === 0) continue; // a 0ms receipt is a no-op observation, not a tool call
    const group = byTool.get(tool);
    if (group) group.push(ms);
    else byTool.set(tool, [ms]);
    all.push(ms);
  }
  if (!all.length) return emptyToolDuration(agentMs);
  const total = all.reduce((sum, value) => sum + value, 0);
  const agent = Math.max(0, agentMs);
  return {
    n: all.length,
    total_ms: Math.round(total),
    p50_ms: Math.round(nearestRank(all, 0.5)),
    p95_ms: Math.round(nearestRank(all, 0.95)),
    max_ms: Math.round(Math.max(...all)),
    agent_ms: agent,
    share_of_agent: agent > 0 ? Math.round((total / agent) * 1000) / 1000 : 0,
    // Tool time can exceed agent_ms when the run aborts before cleanup; never report a negative remainder.
    unattributed_ms: Math.max(0, Math.round(agent - total)),
    by_tool: [...byTool.entries()]
      .map(([tool, values]) => stat(tool, values))
      .sort((a, b) => b.total_ms - a.total_ms || a.tool.localeCompare(b.tool)),
  };
}

export async function summarizeToolDurations(traceFile: string, agentMs: number): Promise<ToolDurationSummary> {
  let text: string;
  try {
    text = await readFile(traceFile, "utf8");
  } catch {
    return emptyToolDuration(agentMs);
  }
  const lines: Array<{ type?: string; payload?: { tool?: string; duration_ms?: number } }> = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw) as { type?: string; payload?: { tool?: string; duration_ms?: number } });
    } catch {
      // A truncated tail line is normal when the run was killed; keep the complete lines.
    }
  }
  return summarizeReceipts(lines, agentMs);
}
