import type { TraceRecorder } from "../trace/recorder.ts";

export interface SignalCaptureOptions {
  base: string;
  trace: TraceRecorder;
  /** Plan §4.2: signal_capture.poll_interval_ms. */
  pollIntervalMs: number;
  /** After an input action, poll faster for this long to catch short-lived states. */
  burstMs: number;
}

export interface SignalSummary {
  source: "backend_attempts";
  attempts_seen: number;
  first_ms: number | null;
  last_ms: number | null;
  intervals_ms: number[];
}

/**
 * Samples demo `/api/attempts` at a fixed interval and records every change as a `signal` event.
 * This is the `backend_attempts` source from plan §4.2/§6.1-8: it observes submissions that the
 * UI only shows for a moment, without spending model turns on polling.
 */
export class SignalCapture {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private lastTotal = -1;
  private lastChangeAt: number | null = null;
  private firstChangeAt: number | null = null;
  private seen = 0;
  private burstUntil = 0;
  private readonly intervals: number[] = [];
  private readonly burstIntervalMs = 10;

  constructor(private readonly options: SignalCaptureOptions) {}

  start(): void {
    void this.poll();
  }

  /** Called on every input action: short-lived states are most likely right after a click/type. */
  burst(): void {
    this.burstUntil = performance.now() + this.options.burstMs;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  summary(): SignalSummary {
    return {
      source: "backend_attempts",
      attempts_seen: this.seen,
      first_ms: this.firstChangeAt,
      last_ms: this.lastChangeAt,
      intervals_ms: this.intervals,
    };
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    let body: { total?: number } | undefined;
    try {
      const response = await fetch(`${this.options.base}/api/attempts`);
      if (response.ok) body = (await response.json()) as { total?: number };
    } catch {
      // A transient fetch failure must not stop sampling; the next tick retries.
    }
    const total = typeof body?.total === "number" ? body.total : this.lastTotal;
    if (this.lastTotal < 0) {
      this.lastTotal = total;
    } else if (total !== this.lastTotal) {
      const now = this.options.trace.nowMono();
      if (this.lastChangeAt !== null) this.intervals.push(now - this.lastChangeAt);
      this.lastChangeAt = now;
      this.firstChangeAt ??= now;
      this.seen += total - this.lastTotal;
      await this.options.trace.record({
        actor: "env",
        type: "signal",
        payload: {
          source: "backend_attempts",
          attempts_total: total,
          delta: total - this.lastTotal,
          since_last_ms: this.intervals.length ? this.intervals[this.intervals.length - 1] : null,
          in_burst: performance.now() <= this.burstUntil,
        },
      });
      this.lastTotal = total;
    }
    const interval = performance.now() <= this.burstUntil ? this.burstIntervalMs : this.options.pollIntervalMs;
    this.timer = setTimeout(() => void this.poll(), interval);
  }
}
