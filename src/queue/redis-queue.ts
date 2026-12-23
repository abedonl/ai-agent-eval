import { Redis } from "ioredis";
import type {
  ClaimResult,
  CompleteOutcome,
  CompleteReason,
  Lease,
  QueueClient,
  QueueStats,
  QueueTask,
  TaskResult,
  TaskState,
  TaskView,
} from "./contracts.ts";

/**
 * Redis-backed QueueClient. Every state transition is one Lua script, so claim/heartbeat/complete
 * are atomic even when many worker processes race. The wire contract is identical to the local
 * HTTP broker: workers and controller need no changes to switch transports.
 *
 * Key layout (all keys share the prefix so a Redis Cluster hash tag can be added later):
 *   <p>:pending        list   task ids waiting to be claimed
 *   <p>:running        zset   task id -> lease expiry (for reap scans)
 *   <p>:task:<id>      hash   state / payload / attempts / workerId / token / leaseId / expiresAt
 *   <p>:result:<id>    hash   winning result (fencing token recorded)
 *   <p>:seen           set    enqueued ids (idempotent enqueue)
 *   <p>:stats          hash   reaped / heartbeats / rejectedWrites counters
 *
 * `now` is passed by the caller rather than read via TIME inside Lua, so tests can control the
 * clock deterministically and all replicas observe the same timestamp.
 */
export interface RedisQueueOptions {
  url?: string;
  prefix?: string;
  leaseMs?: number;
  lazyConnect?: boolean;
}

// --- Lua scripts ---------------------------------------------------------------------------

const ENQUEUE = `
local queued = 0
for i = 1, #ARGV, 2 do
  local id = ARGV[i]
  local payload = ARGV[i + 1]
  if redis.call('SADD', KEYS[2], id) == 1 then
    redis.call('RPUSH', KEYS[1], id)
    redis.call('HSET', KEYS[3] .. ':' .. id, 'state', 'pending', 'payload', payload, 'attempts', 0)
    queued = queued + 1
  end
end
return queued
`;

// KEYS: pending, running, taskPrefix, stats
// ARGV: now, workerId, leaseMs, leasePrefix
const CLAIM = `
local now = tonumber(ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', now)
for _, id in ipairs(expired) do
  local taskKey = KEYS[3] .. ':' .. id
  redis.call('HSET', taskKey, 'state', 'pending')
  redis.call('HDEL', taskKey, 'workerId', 'leaseId', 'expiresAt')
  redis.call('ZREM', KEYS[2], id)
  redis.call('RPUSH', KEYS[1], id)
  redis.call('HINCRBY', KEYS[4], 'reaped', 1)
end
local id = redis.call('LPOP', KEYS[1])
if not id then return nil end
local taskKey = KEYS[3] .. ':' .. id
local token = tonumber(redis.call('HINCRBY', taskKey, 'token', 1))
local expiresAt = now + tonumber(ARGV[3])
local leaseId = ARGV[4] .. '-' .. id .. '-' .. token
redis.call('HSET', taskKey, 'state', 'running', 'workerId', ARGV[2],
  'token', token, 'leaseId', leaseId, 'expiresAt', expiresAt)
redis.call('HINCRBY', taskKey, 'attempts', 1)
redis.call('ZADD', KEYS[2], expiresAt, id)
return {id, redis.call('HGET', taskKey, 'payload'), leaseId, token, expiresAt}
`;

// KEYS: taskPrefix, running, stats
// ARGV: taskId, leaseId, token, now, leaseMs
const HEARTBEAT = `
local taskKey = KEYS[1] .. ':' .. ARGV[1]
local token = tonumber(ARGV[3])
if redis.call('HGET', taskKey, 'state') ~= 'running' then return 0 end
if redis.call('HGET', taskKey, 'leaseId') ~= ARGV[2] then return 0 end
if tonumber(redis.call('HGET', taskKey, 'token')) ~= token then return 0 end
local expiresAt = tonumber(redis.call('HGET', taskKey, 'expiresAt'))
if not expiresAt or expiresAt <= tonumber(ARGV[4]) then return 0 end
local nextExpiry = tonumber(ARGV[4]) + tonumber(ARGV[5])
redis.call('HSET', taskKey, 'expiresAt', nextExpiry)
redis.call('ZADD', KEYS[2], nextExpiry, ARGV[1])
redis.call('HINCRBY', KEYS[3], 'heartbeats', 1)
return 1
`;

// KEYS: taskPrefix, resultPrefix, running, stats
// ARGV: taskId, leaseId, token, workerId, valueJson, now
const COMPLETE = `
local taskId = ARGV[1]
local taskKey = KEYS[1] .. ':' .. taskId
local resultKey = KEYS[2] .. ':' .. taskId
local token = tonumber(ARGV[3])
if redis.call('EXISTS', resultKey) == 1 then
  if tonumber(redis.call('HGET', resultKey, 'token')) == token then
    return {'already-done', '1'}
  end
  redis.call('HINCRBY', KEYS[4], 'rejectedWrites', 1)
  return {'stale-token', '0'}
end
if redis.call('HGET', taskKey, 'state') ~= 'running' then
  redis.call('HINCRBY', KEYS[4], 'rejectedWrites', 1)
  return {'not-running', '0'}
end
if redis.call('HGET', taskKey, 'leaseId') ~= ARGV[2] then
  redis.call('HINCRBY', KEYS[4], 'rejectedWrites', 1)
  return {'stale-lease', '0'}
end
if tonumber(redis.call('HGET', taskKey, 'token')) ~= token then
  redis.call('HINCRBY', KEYS[4], 'rejectedWrites', 1)
  return {'stale-token', '0'}
end
local expiresAt = tonumber(redis.call('HGET', taskKey, 'expiresAt'))
if not expiresAt or expiresAt <= tonumber(ARGV[6]) then
  redis.call('HINCRBY', KEYS[4], 'rejectedWrites', 1)
  return {'expired', '0'}
end
redis.call('HSET', resultKey, 'taskId', taskId, 'workerId', ARGV[4],
  'value', ARGV[5], 'completedAt', ARGV[6], 'token', token)
redis.call('HSET', taskKey, 'state', 'done')
redis.call('ZREM', KEYS[3], taskId)
return {'accepted', '1'}
`;

// Lua returns an array, not a map: [taskId, payloadJson, leaseId, token, expiresAt]
type RawClaim = [string, string, string, number, number];

export class RedisQueueClient<TPayload = unknown, TResult = unknown> implements QueueClient<TPayload, TResult> {
  private readonly redis: Redis;
  private readonly prefix: string;
  private readonly leaseMs: number;
  private readonly ownsConnection: boolean;

  constructor(options: RedisQueueOptions = {}) {
    this.prefix = options.prefix ?? "eval:queue";
    this.leaseMs = options.leaseMs ?? 3_000;
    this.ownsConnection = options.lazyConnect !== true;
    this.redis = new Redis(options.url ?? "redis://127.0.0.1:6379", {
      lazyConnect: options.lazyConnect === true,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: true,
    });
  }

  /** For tests: attach to an existing connection without owning its lifecycle. */
  static fromRedis<TPayload, TResult>(redis: Redis, prefix = "eval:queue", leaseMs = 3_000) {
    const client = Object.create(RedisQueueClient.prototype) as RedisQueueClient<TPayload, TResult>;
    Object.assign(client, { redis, prefix, leaseMs, ownsConnection: false });
    return client;
  }

  private get taskPrefix() { return `${this.prefix}:task`; }
  private get resultPrefix() { return `${this.prefix}:result`; }
  private get pendingKey() { return `${this.prefix}:pending`; }
  private get runningKey() { return `${this.prefix}:running`; }
  private get statsKey() { return `${this.prefix}:stats`; }
  private get seenKey() { return `${this.prefix}:seen`; }

  async enqueue(tasks: QueueTask<TPayload>[]): Promise<void> {
    if (!tasks.length) return;
    const args: string[] = [];
    for (const task of tasks) args.push(task.id, JSON.stringify(task.payload));
    await this.redis.eval(ENQUEUE, 3, this.pendingKey, this.seenKey, this.taskPrefix, ...args);
  }

  async claim(workerId: string, leaseMs = this.leaseMs): Promise<ClaimResult<TPayload> | null> {
    const raw = await this.redis.eval(CLAIM, 4,
      this.pendingKey, this.runningKey, this.taskPrefix, this.statsKey,
      Date.now(), workerId, leaseMs, this.prefix) as RawClaim | null;
    if (!raw) return null;
    const [id, payload, leaseId, token, expiresAt] = raw;
    const lease: Lease = {
      taskId: id,
      leaseId,
      token: Number(token),
      expiresAt: Number(expiresAt),
    };
    return { task: { id, payload: JSON.parse(payload) as TPayload }, lease };
  }

  async heartbeat(lease: Lease, leaseMs = this.leaseMs): Promise<boolean> {
    const ok = await this.redis.eval(HEARTBEAT, 3,
      this.taskPrefix, this.runningKey, this.statsKey,
      lease.taskId, lease.leaseId, lease.token, Date.now(), leaseMs) as number;
    return ok === 1;
  }

  async complete(lease: Lease, workerId: string, value: TResult): Promise<CompleteOutcome> {
    const raw = await this.redis.eval(COMPLETE, 4,
      this.taskPrefix, this.resultPrefix, this.runningKey, this.statsKey,
      lease.taskId, lease.leaseId, lease.token, workerId, JSON.stringify(value), Date.now()) as [string, string];
    return { accepted: raw[1] === "1", reason: String(raw[0]) as CompleteReason };
  }

  async view(): Promise<TaskView[]> {
    const keys = await this.redis.keys(`${this.taskPrefix}:*`);
    if (!keys.length) return [];
    const pipeline = this.redis.pipeline();
    for (const key of keys) pipeline.hgetall(key);
    const replies = await pipeline.exec();
    return keys.map((key, index) => {
      const hash = (replies?.[index]?.[1] ?? {}) as Record<string, string>;
      const view: TaskView = {
        id: key.slice(this.taskPrefix.length + 1),
        state: (hash.state ?? "pending") as TaskState,
        attempts: Number(hash.attempts ?? 0),
      };
      if (hash.workerId) view.workerId = hash.workerId;
      if (hash.token) view.token = Number(hash.token);
      if (hash.expiresAt) view.expiresAt = Number(hash.expiresAt);
      return view;
    });
  }

  async stats(): Promise<QueueStats> {
    const [hash, views] = await Promise.all([
      this.redis.hgetall(this.statsKey),
      this.view(),
    ]);
    return {
      total: views.length,
      pending: views.filter((item) => item.state === "pending").length,
      running: views.filter((item) => item.state === "running").length,
      done: views.filter((item) => item.state === "done").length,
      reaped: Number(hash.reaped ?? 0),
      heartbeats: Number(hash.heartbeats ?? 0),
      rejectedWrites: Number(hash.rejectedWrites ?? 0),
    };
  }

  async results(): Promise<TaskResult<TResult>[]> {
    const keys = await this.redis.keys(`${this.resultPrefix}:*`);
    if (!keys.length) return [];
    const pipeline = this.redis.pipeline();
    for (const key of keys) pipeline.hgetall(key);
    const replies = await pipeline.exec();
    return keys.map((key, index) => {
      const hash = (replies?.[index]?.[1] ?? {}) as Record<string, string>;
      return {
        taskId: hash.taskId || key.slice(this.resultPrefix.length + 1),
        workerId: hash.workerId ?? "unknown",
        value: JSON.parse(hash.value ?? "null") as TResult,
        completedAt: Number(hash.completedAt ?? 0),
        token: Number(hash.token ?? 0),
      };
    });
  }

  /** Wipe this namespace only. Useful between tests sharing one Redis instance. */
  async flush(): Promise<void> {
    const keys = await this.redis.keys(`${this.prefix}:*`);
    if (keys.length) await this.redis.del(...keys);
  }

  async close(): Promise<void> {
    if (this.ownsConnection) await this.redis.quit();
  }
}
