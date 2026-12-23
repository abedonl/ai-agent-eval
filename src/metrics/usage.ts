import type { AssistantMessage } from "@earendil-works/pi-ai";

/**
 * Aggregated LLM token accounting for one logical segment (the agent loop, the judge).
 * `cost_usd` is the catalog estimate at the configured per-mtok prices, not a bill.
 */
export interface UsageSummary {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  cost_usd: number;
  /** Number of LLM calls that contributed tokens. */
  messages: number;
}

export function emptyUsage(): UsageSummary {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, total_tokens: 0, cost_usd: 0, messages: 0 };
}

function roundCost(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Sums per-message usages; null/undefined entries are simply skipped. */
export function sumUsages(messages: Array<AssistantMessage | undefined | null>): UsageSummary {
  const total = emptyUsage();
  for (const message of messages) {
    if (!message?.usage) continue;
    total.input += message.usage.input;
    total.output += message.usage.output;
    total.cache_read += message.usage.cacheRead;
    total.cache_write += message.usage.cacheWrite;
    total.total_tokens += message.usage.totalTokens;
    total.cost_usd += message.usage.cost.total;
    total.messages += 1;
  }
  total.cost_usd = roundCost(total.cost_usd);
  return total;
}

/** Merges already-aggregated summaries (e.g. every run of a repeat batch) into one. */
export function combineUsage(values: Array<UsageSummary | null | undefined>): UsageSummary {
  const total = emptyUsage();
  for (const value of values) {
    if (!value) continue;
    total.input += value.input;
    total.output += value.output;
    total.cache_read += value.cache_read;
    total.cache_write += value.cache_write;
    total.total_tokens += value.total_tokens;
    total.cost_usd += value.cost_usd;
    total.messages += value.messages;
  }
  total.cost_usd = roundCost(total.cost_usd);
  return total;
}

/**
 * Lenient reader for persisted summaries: older run.json files have no `metrics.tokens`,
 * and partial rows (a crashed run) may miss individual fields.
 */
export function usageSummaryOf(value: unknown): UsageSummary | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const num = (key: string): number => (typeof raw[key] === "number" && Number.isFinite(raw[key]) ? raw[key] : 0);
  return {
    input: num("input"),
    output: num("output"),
    cache_read: num("cache_read"),
    cache_write: num("cache_write"),
    total_tokens: num("total_tokens"),
    cost_usd: num("cost_usd"),
    messages: num("messages"),
  };
}
