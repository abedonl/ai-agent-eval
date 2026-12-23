import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { ExpectSchema, type Expect } from "../src/config/schema.ts";
import { evaluateExpect } from "../src/oracle/hard.ts";
import type { ComputerUseClient } from "../src/runtime/computer-use-adapter.ts";
import type { WebSnapshot } from "../src/web/browser.ts";

const page: WebSnapshot = {
  url: "http://app.local/orders?status=done",
  title: "Orders",
  text: "订单已提交 ORD-1001",
  alerts: [],
  console_errors: ["console: failed to load favicon", "pageerror: boom"],
  elements: [
    { ref: "e1", role: "textbox", name: "手机号", tag: "input", value: "15720494939" },
    { ref: "e2", role: "button", name: "Submit order", tag: "button", disabled: true },
    { ref: "e3", role: "checkbox", name: "同意条款", tag: "input", value: "checked" },
  ],
};

const desktopClient = {
  call: async () => ({
    isError: false,
    text: "",
    details: {
      ui: {
        elements: [
          { hint: "e1", automation_id: "txt_order_no", name: "订单号", value: "ORD-1001", enabled: true },
          { hint: "e2", automation_id: "btn_submit", name: "Submit order", value: "", enabled: false },
        ],
      },
    },
  }),
} as unknown as ComputerUseClient;

describe("ExpectSchema additions", () => {
  it("rejects an empty locator", () => {
    const parsed = ExpectSchema.safeParse({ type: "element_absent", by: {} });
    expect(parsed.success).toBe(false);
  });

  it("rejects http_json without any assertion", () => {
    const parsed = ExpectSchema.safeParse({
      type: "http_json",
      method: "GET",
      url: "/api/orders",
      json_path: "$.total",
    });
    expect(parsed.success).toBe(false);
  });

  it("defaults console_no_error ignore to an empty list", () => {
    const parsed = ExpectSchema.safeParse({ type: "console_no_error" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toMatchObject({ ignore: [] });
  });

  it("rejects an invalid regex", () => {
    const parsed = ExpectSchema.safeParse({ type: "url_matches", matches: "[" });
    expect(parsed.success).toBe(false);
  });
});

describe("web element assertions", () => {
  it("checks absence by role and name", async () => {
    const present: Expect = { type: "element_absent", by: { role: "button", name: "Submit order" } };
    const absent: Expect = { type: "element_absent", by: { name: "不存在的按钮" } };
    expect((await evaluateExpect(present, { base: "", page })).ok).toBe(false);
    expect((await evaluateExpect(absent, { base: "", page })).ok).toBe(true);
  });

  it("checks disabled and checked state", async () => {
    const disabled: Expect = { type: "element_state", by: { name: "Submit order" }, state: "disabled" };
    const checked: Expect = { type: "element_state", by: { name: "同意条款" }, state: "checked" };
    const unchecked: Expect = { type: "element_state", by: { name: "同意条款" }, state: "unchecked" };
    expect((await evaluateExpect(disabled, { base: "", page })).ok).toBe(true);
    expect((await evaluateExpect(checked, { base: "", page })).ok).toBe(true);
    expect((await evaluateExpect(unchecked, { base: "", page })).ok).toBe(false);
  });

  it("checks value_matches on the element value", async () => {
    const assertion: Expect = {
      type: "element_state",
      by: { name: "手机号" },
      state: "visible",
      value_matches: "^157\\d+$",
    };
    expect((await evaluateExpect(assertion, { base: "", page })).ok).toBe(true);
  });

  it("matches the final URL", async () => {
    const assertion: Expect = { type: "url_matches", matches: "/orders\\?status=done" };
    expect((await evaluateExpect(assertion, { base: "", page })).ok).toBe(true);
  });

  it("fails on console errors unless ignored", async () => {
    const failing: Expect = { type: "console_no_error", ignore: [] };
    const ignored: Expect = { type: "console_no_error", ignore: ["favicon", "^pageerror: boom$"] };
    const result = await evaluateExpect(failing, { base: "", page });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("2 error(s)");
    expect((await evaluateExpect(ignored, { base: "", page })).ok).toBe(true);
  });
});

describe("desktop element assertions", () => {
  it("checks absence and enabled state from UIA", async () => {
    const absent: Expect = { type: "element_absent", by: { automationId: "txt_missing" } };
    const present: Expect = { type: "element_absent", by: { automationId: "txt_order_no" } };
    const disabled: Expect = { type: "element_state", by: { automationId: "btn_submit" }, state: "disabled" };
    const context = { base: "", client: desktopClient, address: "computer:local/w1" };
    expect((await evaluateExpect(absent, context)).ok).toBe(true);
    expect((await evaluateExpect(present, context)).ok).toBe(false);
    expect((await evaluateExpect(disabled, context)).ok).toBe(true);
  });

  it("rejects checked state because UIA snapshots do not expose it", async () => {
    const assertion: Expect = { type: "element_state", by: { automationId: "btn_submit" }, state: "checked" };
    await expect(evaluateExpect(assertion, {
      base: "",
      client: desktopClient,
      address: "computer:local/w1",
    })).rejects.toThrow(/only supported on web/);
  });
});

describe("HTTP assertions", () => {
  let server: Server;
  let base = "";

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === "/json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ total: 2, items: [{ id: 1 }, { id: 2 }], ok: true }));
        return;
      }
      if (request.url === "/missing") {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not found" }));
        return;
      }
      response.writeHead(500, { "content-type": "text/plain" });
      response.end("boom");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("accepts a status or a list of statuses", async () => {
    const notFound: Expect = { type: "http_status", method: "GET", url: "/missing", status: 404 };
    const either: Expect = { type: "http_status", method: "GET", url: "/missing", status: [200, 404] };
    const wrong: Expect = { type: "http_status", method: "GET", url: "/missing", status: 200 };
    expect((await evaluateExpect(notFound, { base })).ok).toBe(true);
    expect((await evaluateExpect(either, { base })).ok).toBe(true);
    expect((await evaluateExpect(wrong, { base })).ok).toBe(false);
  });

  it("supports array length, index access and existence", async () => {
    const length: Expect = {
      type: "http_json",
      method: "GET",
      url: "/json",
      json_path: "$.items.length",
      length_eq: 2,
    };
    const indexed: Expect = {
      type: "http_json",
      method: "GET",
      url: "/json",
      json_path: "$.items[0].id",
      eq: 1,
    };
    const missing: Expect = {
      type: "http_json",
      method: "GET",
      url: "/json",
      json_path: "$.missing",
      exists: false,
    };
    const wrongLength: Expect = {
      type: "http_json",
      method: "GET",
      url: "/json",
      json_path: "$.items.length",
      length_eq: 3,
    };
    expect((await evaluateExpect(length, { base })).ok).toBe(true);
    expect((await evaluateExpect(indexed, { base })).ok).toBe(true);
    expect((await evaluateExpect(missing, { base })).ok).toBe(true);
    expect((await evaluateExpect(wrongLength, { base })).ok).toBe(false);
  });

  it("reports a non-2xx response as a failed assertion rather than throwing", async () => {
    const assertion: Expect = {
      type: "http_json",
      method: "GET",
      url: "/missing",
      json_path: "$.total",
      gte: 1,
    };
    const result = await evaluateExpect(assertion, { base });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("HTTP 404");
  });
});

describe("signal assertions", () => {
  it("requires a comparison in the schema", () => {
    expect(ExpectSchema.safeParse({ type: "signal", key: "dropped_total" }).success).toBe(false);
    expect(ExpectSchema.safeParse({ type: "signal", key: "dropped_total", eq: 0 }).success).toBe(true);
  });

  it("compares the captured end-of-run signal", async () => {
    const clean: Expect = { type: "signal", key: "dropped_total", eq: 0 };
    const drops: Expect = { type: "signal", key: "dropped_total", eq: 0 };
    const moreThanOne: Expect = { type: "signal", key: "orders_total", gte: 2 };
    expect((await evaluateExpect(clean, { base: "", signals: { dropped_total: 0 } })).ok).toBe(true);
    expect((await evaluateExpect(drops, { base: "", signals: { dropped_total: 7 } })).ok).toBe(false);
    expect((await evaluateExpect(moreThanOne, { base: "", signals: { orders_total: 1 } })).ok).toBe(false);
  });

  it("fails closed when the signal was never captured", async () => {
    const assertion: Expect = { type: "signal", key: "dropped_total", eq: 0 };
    const result = await evaluateExpect(assertion, { base: "", signals: {} });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("unavailable");
  });
});
