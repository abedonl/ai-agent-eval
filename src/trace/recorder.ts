import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type TraceType =
  | "observe"
  | "intent"
  | "action"
  | "receipt"
  | "change"
  | "signal"
  | "note"
  | "give_up"
  | "variant"
  | "denied"
  | "wrong_foreground"
  | "feedback"
  | "step"
  | "api"
  | "outcome";

export interface TraceEvent {
  run_id: string;
  session_id: string;
  ts_mono: number;
  ts_wall: string;
  actor: "agent" | "motor" | "env" | "load" | "experiment";
  type: TraceType;
  step?: number;
  action_mode?: "semantic" | "physical" | "vision";
  input_path?: "uia" | "background" | "foreground" | "coordinate" | "web";
  foreground_pid_match?: boolean;
  foreground_match_basis?: "hwnd" | "pid_set";
  oracle_source?: "hard" | "goal_judge" | "hard+goal_judge" | "steps" | "api";
  payload: unknown;
}

export class TraceRecorder {
  private readonly start = performance.now();
  private readonly events: TraceEvent[] = [];
  private step = 0;
  /**
   * Agent events are recorded without awaiting, while signal capture awaits its own writes.
   * Concurrent appendFile on the same handle fails on Windows, so writes are serialized here.
   */
  private writeChain: Promise<void> = Promise.resolve();
  /**
   * The first write truncates instead of appending. A trace file describes exactly one run:
   * when a run directory is reused (canary replay, `--out` pointing at an existing run), an
   * append would glue the previous run's events in front of this one and the file would still
   * look valid. `resetRunArtifacts` clears the same file earlier; this is the backstop for
   * callers that construct a recorder without going through that path.
   */
  private initialized = false;

  constructor(
    readonly runId: string,
    readonly sessionId: string,
    private readonly file: string | undefined,
    /**
     * Applied to every event before it is kept or written. trace.jsonl carries typed text and
     * page excerpts, which is exactly where PII ends up, so redaction happens at the single
     * point where an event becomes durable rather than at each call site.
     */
    private readonly redact?: (value: unknown) => unknown,
  ) {}

  /** Single clock for every event source: signal capture must not invent its own time base. */
  nowMono(): number {
    return Math.round((performance.now() - this.start) * 1000) / 1000;
  }

  async record(event: Omit<TraceEvent, "run_id" | "session_id" | "ts_mono" | "ts_wall">): Promise<void> {
    const draft: TraceEvent = {
      run_id: this.runId,
      session_id: this.sessionId,
      ts_mono: this.nowMono(),
      ts_wall: new Date().toISOString(),
      ...event,
    };
    const full = (this.redact ? this.redact(draft) : draft) as TraceEvent;
    if (event.type === "action" || event.type === "intent") this.step += 1;
    this.events.push(full);
    if (this.file) {
      const target = this.file;
      this.writeChain = this.writeChain
        .then(async () => {
          await mkdir(path.dirname(target), { recursive: true });
          // Decided inside the chain so the first *executed* write wins regardless of how many
          // records were queued before the directory existed.
          if (!this.initialized) {
            this.initialized = true;
            await writeFile(target, JSON.stringify(full) + "\n", "utf8");
            return;
          }
          await appendFile(target, JSON.stringify(full) + "\n", "utf8");
        })
        .catch((error: unknown) => {
          // A lost trace line must be visible, not silently dropped.
          console.error(`trace write failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      await this.writeChain;
    }
  }

  all(): readonly TraceEvent[] {
    return this.events;
  }

  /** Where events are appended, so probes can cite the file that holds their evidence. */
  get filePath(): string | undefined {
    return this.file;
  }

  types(): Set<TraceType> {
    return new Set(this.events.map((event) => event.type));
  }
}
