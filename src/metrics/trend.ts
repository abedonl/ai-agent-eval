import { computeSuiteMetrics, type RunSample } from "./suite.ts";

/**
 * Trend series (testing-gaps P1-9).
 *
 * Reuses `computeSuiteMetrics` on each day bucket instead of recomputing ratios by hand, so the
 * honesty rules (unknown excluded from the denominator, k<2 not counted as pass@k) hold per day
 * too — a day with three `unknown` runs must not look like a 0% pass rate.
 */

export interface TrendPoint {
  date: string;
  runs: number;
  pass: number;
  fail: number;
  unknown: number;
  pass_rate: number | null;
  flaky: number;
  cost_usd: number;
  p95_ms: number | null;
}

export interface TrendSeries {
  from: string;
  to: string;
  days: number;
  points: TrendPoint[];
  /** Totals across the window, using the same rules as `npm run metrics`. */
  totals: { runs: number; pass_rate: number | null; flaky: number; cost_usd: number };
  notes: string[];
}

const dayOf = (iso: string): string | null => {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
};

function daysBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (Number.isNaN(cursor.getTime()) || Number.isNaN(end.getTime())) return out;
  while (cursor.getTime() <= end.getTime()) {
    out.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

/**
 * @param windowDays how many calendar days back from the newest sample to include. Days with no
 *   runs are kept as empty points: dropping them makes a silent week look like continuous testing.
 */
export function computeTrend(samples: RunSample[], options: { windowDays?: number; today?: string } = {}): TrendSeries {
  const windowDays = options.windowDays ?? 14;
  const dated = samples
    .map((sample) => ({ sample, date: dayOf(sample.started_at) }))
    .filter((entry): entry is { sample: RunSample; date: string } => entry.date !== null);

  const notes: string[] = [];
  const datedRuns = dated.length;
  if (datedRuns < samples.length) {
    notes.push(`${samples.length - datedRuns} 次运行缺少可解析的 started_at，未进入趋势`);
  }
  if (datedRuns === 0) {
    return {
      from: "", to: "", days: 0, points: [],
      totals: { runs: 0, pass_rate: null, flaky: 0, cost_usd: 0 },
      notes: [...notes, "没有带日期的运行记录，趋势为空"],
    };
  }

  const allDates = dated.map((entry) => entry.date).sort();
  const to = options.today ?? allDates[allDates.length - 1]!;
  const toDate = new Date(`${to}T00:00:00Z`);
  const fromDate = new Date(toDate.getTime() - (windowDays - 1) * 86_400_000);
  const from = fromDate.toISOString().slice(0, 10);

  const inWindow = dated.filter((entry) => entry.date >= from && entry.date <= to);
  const byDay = new Map<string, RunSample[]>();
  for (const entry of inWindow) {
    const list = byDay.get(entry.date) ?? [];
    list.push(entry.sample);
    byDay.set(entry.date, list);
  }

  const points = daysBetween(from, to).map((date) => {
    const runs = byDay.get(date) ?? [];
    if (runs.length === 0) {
      return { date, runs: 0, pass: 0, fail: 0, unknown: 0, pass_rate: null, flaky: 0, cost_usd: 0, p95_ms: null };
    }
    const metrics = computeSuiteMetrics(runs);
    return {
      date,
      runs: metrics.totals.runs,
      pass: metrics.totals.pass,
      fail: metrics.totals.fail,
      unknown: metrics.totals.unknown,
      pass_rate: metrics.pass_rate.value,
      flaky: metrics.flake.flaky,
      cost_usd: metrics.cost.total_usd,
      p95_ms: metrics.duration.p95_ms,
    };
  });

  const overall = computeSuiteMetrics(inWindow.map((entry) => entry.sample));
  const emptyDays = points.filter((point) => point.runs === 0).length;
  if (emptyDays === points.length) {
    notes.push(`最近 ${windowDays} 天没有运行记录`);
  } else if (emptyDays > 0) {
    notes.push(`${windowDays} 天里有 ${emptyDays} 天空跑，趋势按自然日留空而不是压缩`);
  }

  return {
    from,
    to,
    days: points.length,
    points,
    totals: { runs: overall.totals.runs, pass_rate: overall.pass_rate.value, flaky: overall.flake.flaky, cost_usd: overall.cost.total_usd },
    notes,
  };
}
