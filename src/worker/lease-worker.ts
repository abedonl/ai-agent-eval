import { readRunFiles } from "../admin/model/run.ts";
import { createQueueClient, parseTransport } from "../queue/factory.ts";

/**
 * Leased worker process: compete for tasks, renew a TTL lease while working, then complete.
 * Stdout is JSONL events so the controller can reconstruct what happened (including a crash).
 */
function arg(name: string): string | undefined {
  const flag = `--${name}`;
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

interface WorkerPayload {
  files: string[];
}
interface WorkerResult {
  parsed: number;
  files: number;
  achieved: number;
}

const queueUrl = arg("broker") ?? arg("redis-url");
if (!queueUrl) {
  process.stderr.write("lease-worker: --broker <url> or --redis-url <url> is required\n");
  process.exit(2);
}
const transport = parseTransport(arg("transport"));
const prefix = arg("prefix");
const workerId = arg("worker-id") ?? "worker";
const leaseMs = Number(arg("lease-ms") ?? 900);
const heartbeatMs = Number(arg("heartbeat-ms") ?? 150);
const workMs = Number(arg("work-ms") ?? 0);
const crashOn = arg("crash-on");
const maxTicks = Number(arg("max-ticks") ?? 40);
const emptyLimit = Number(arg("empty-limit") ?? 3);
// Wait long enough on an empty queue for an in-flight lease to expire and be reclaimed;
// otherwise a fast worker exits before a crashed peer's task becomes available.
const emptyWaitMs = Number(arg("empty-wait-ms") ?? Math.max(150, Math.min(leaseMs, 400)));

const client = createQueueClient<WorkerPayload, WorkerResult>(transport, queueUrl!, {
  prefix, leaseMs,
});
const emit = (event: string, detail: Record<string, unknown> = {}) => {
  process.stdout.write(`${JSON.stringify({ event, workerId, at: Date.now(), ...detail })}\n`);
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function processLease(claim: NonNullable<Awaited<ReturnType<typeof client.claim>>>): Promise<void> {
  const { task, lease } = claim;
  emit("claimed", { taskId: task.id, token: lease.token });

  if (crashOn && task.id === crashOn) {
    emit("crash", { taskId: task.id, token: lease.token, lease });
    // Simulate a hard kill: no heartbeat, no completion. The lease must expire and be reclaimed.
    process.exit(9);
  }

  let timer: NodeJS.Timeout | undefined;
  if (heartbeatMs > 0) {
    timer = setInterval(() => {
      void client.heartbeat(lease).then((ok) => {
        if (!ok) emit("heartbeat-lost", { taskId: task.id, token: lease.token });
      }).catch(() => emit("heartbeat-error", { taskId: task.id, token: lease.token }));
    }, heartbeatMs);
    timer.unref();
  }

  try {
    if (workMs > 0) await sleep(workMs);
    const runs = await readRunFiles(task.payload.files ?? []);
    const value = {
      parsed: runs.length,
      files: task.payload.files?.length ?? 0,
      achieved: runs.filter((run) => run.state === "achieved").length,
    };
    const outcome = await client.complete(lease, workerId, value);
    emit("completed", { taskId: task.id, token: lease.token, ...outcome, value });
  } finally {
    if (timer) clearInterval(timer);
  }
}

let empty = 0;
for (let tick = 0; tick < maxTicks && empty < emptyLimit; tick += 1) {
  const claim = await client.claim(workerId, leaseMs).catch(() => null);
  if (!claim) {
    empty += 1;
    await sleep(emptyWaitMs);
    continue;
  }
  empty = 0;
  await processLease(claim);
}
emit("stopped", { ticks: maxTicks });
