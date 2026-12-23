import { createServer } from "node:http";

const PORT = Number(process.env.DEMO_API_PORT ?? 8787);
const VALIDATION_DELAY_MS = Number(process.env.DEMO_VALIDATION_DELAY_MS ?? 3000);
/**
 * Fault-injection switches for canaries (known-bad builds). Defaults keep the app
 * behaving like the healthy demo, so existing scenarios are unaffected.
 * - DEMO_SKIP_PHONE_VALIDATION=1: accept any phone, including malformed ones.
 * - DEMO_ORDERS_ALWAYS_EMPTY=1:   POST still stores, but the read endpoint reports nothing.
 * - DEMO_IDEMPOTENT=1:            de-duplicate repeat submits of the same phone.
 */
const SKIP_PHONE_VALIDATION = process.env.DEMO_SKIP_PHONE_VALIDATION === "1";
const ORDERS_ALWAYS_EMPTY = process.env.DEMO_ORDERS_ALWAYS_EMPTY === "1";
const IDEMPOTENT = process.env.DEMO_IDEMPOTENT === "1";
const IDEMPOTENT_WINDOW_MS = Number(process.env.DEMO_IDEMPOTENT_WINDOW_MS ?? 15_000);

let orders = [];
let attempts = [];
let sequence = 0;
let clientInfo = null;

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Demo backend. Deliberately has no idempotency and no de-duplication so repeated
 * submits stay observable in /api/attempts (plan §8.1).
 */
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);
  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, { ok: true, validation_delay_ms: VALIDATION_DELAY_MS, client: clientInfo });
  }
  if (req.method === "POST" && url.pathname === "/api/client_hello") {
    clientInfo = await readBody(req);
    return json(res, 200, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/orders") {
    const rejected = attempts.filter((attempt) => attempt.accepted === false).length;
    const dropped = attempts.reduce((sum, attempt) => sum + (Number(attempt.keys_dropped) || 0), 0);
    if (ORDERS_ALWAYS_EMPTY) return json(res, 200, { orders: [], total: 0, rejected_total: rejected, dropped_total: dropped });
    return json(res, 200, { orders, total: orders.length, rejected_total: rejected, dropped_total: dropped });
  }
  if (req.method === "GET" && url.pathname === "/api/attempts") {
    return json(res, 200, { attempts, total: attempts.length });
  }
  if (req.method === "POST" && url.pathname === "/api/reset") {
    orders = [];
    attempts = [];
    sequence = 0;
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/orders") {
    const body = await readBody(req);
    const phone = String(body.phone ?? "");
    const attempt = {
      at: new Date().toISOString(),
      phone,
      keys_seen: Number(body.keys_seen ?? 0),
      keys_dropped: Number(body.keys_dropped ?? 0),
      accepted: false,
      order_id: null,
    };
    attempts.push(attempt);
    await new Promise((resolve) => setTimeout(resolve, VALIDATION_DELAY_MS));
    if (IDEMPOTENT) {
      const existing = orders.find(
        (order) => order.phone === phone && Date.parse(attempt.at) - Date.parse(order.at) < IDEMPOTENT_WINDOW_MS,
      );
      if (existing) {
        attempt.accepted = true;
        attempt.order_id = existing.order_no;
        attempt.deduplicated = true;
        return json(res, 200, existing);
      }
    }
    if (!SKIP_PHONE_VALIDATION && !/^1\d{10}$/.test(phone)) {
      attempt.error = "输入有误";
      return json(res, 400, { error: attempt.error });
    }
    sequence += 1;
    const order = { order_no: `ORD-${String(1000 + sequence)}`, phone, at: attempt.at };
    attempt.accepted = true;
    attempt.order_id = order.order_no;
    orders.push(order);
    return json(res, 201, order);
  }
  return json(res, 404, { error: "not found" });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`demo api listening on http://127.0.0.1:${PORT} (validation delay ${VALIDATION_DELAY_MS}ms)`);
});
