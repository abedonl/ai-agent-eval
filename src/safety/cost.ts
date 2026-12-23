import type { AssistantMessage } from "@earendil-works/pi-ai";
import { sumUsages } from "../metrics/usage.ts";

/**
 * Cost circuit breaker.
 *
 * `max_steps` and `max_minutes` bound *time*, not money. A run that loops on a validation error
 * can stay inside both while the token bill grows without limit; a batch of repeats multiplies
 * it. The limit is checked after every assistant message, before the next one is requested, so
 * the run stops at the ceiling instead of discovering it in the bill.
 */

export interface CostLimits {
  max_cost_usd?: number;
  max_tokens?: number;
}

export type CostExceeded = "max_cost_usd" | "max_tokens" | null;

export interface CostSnapshot {
  cost_usd: number;
  total_tokens: number;
  /** Split out so the budget reason can say what the number is made of. */
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  messages: number;
  limits: CostLimits;
  exceeded: CostExceeded;
}

/** Usage of the agent loop so far, compared against the ceiling. */
export function costSnapshot(usages: AssistantMessage[], limits: CostLimits): CostSnapshot {
  const usage = sumUsages(usages);
  const exceeded: CostExceeded = limits.max_cost_usd !== undefined && usage.cost_usd >= limits.max_cost_usd
    ? "max_cost_usd"
    : limits.max_tokens !== undefined && usage.total_tokens >= limits.max_tokens
      ? "max_tokens"
      : null;
  return {
    cost_usd: Math.round(usage.cost_usd * 10_000) / 10_000,
    total_tokens: usage.total_tokens,
    input: usage.input,
    output: usage.output,
    cache_read: usage.cache_read,
    cache_write: usage.cache_write,
    messages: usage.messages,
    limits,
    exceeded,
  };
}

/** Human line for the run reason and the console. */
export function describeCostExceeded(snapshot: CostSnapshot): string {
  if (snapshot.exceeded === "max_cost_usd") {
    return `成本超过上限：$${snapshot.cost_usd.toFixed(4)} ≥ $${snapshot.limits.max_cost_usd}`;
  }
  if (snapshot.exceeded === "max_tokens") {
    // `total_tokens` sums every token the model processed, and on a cached prompt most of that is
    // the same prefix being re-read once per step. Without the split the line reads as "the run
    // burned 400k tokens", when it actually spent ~24 steps against a ~16k context. Say which,
    // otherwise the ceiling looks like runaway spending and the real cost of a long prompt is
    // invisible.
    const share = snapshot.total_tokens > 0 ? Math.round((snapshot.cache_read / snapshot.total_tokens) * 100) : 0;
    const parts = [`input ${snapshot.input} / output ${snapshot.output}`];
    if (snapshot.cache_read > 0 || snapshot.cache_write > 0) {
      parts.push(`cache_read ${snapshot.cache_read}（占 ${share}%）`);
      if (snapshot.cache_write > 0) parts.push(`cache_write ${snapshot.cache_write}`);
    }
    // The per-message average is what makes the ceiling comparable to `max_steps`: with a 16k
    // prompt, 400k is ~24 steps no matter what `max_steps` says. Without it the operator reads
    // "token 超过上限" as runaway spending and never learns which limit actually fired first.
    const perMessage = snapshot.messages > 0 ? Math.round(snapshot.total_tokens / snapshot.messages) : 0;
    const pace = snapshot.messages > 0 ? `；${snapshot.messages} 条消息，平均每条 ${perMessage}` : "";
    return `token 超过上限：${snapshot.total_tokens} ≥ ${snapshot.limits.max_tokens}`
      + `（${parts.join(" / ")}${pace}；上限按模型处理总量计）`;
  }
  return "";
}
