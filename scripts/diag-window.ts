import path from "node:path";
import { loadAppConfig, loadDenyRules, ROOT } from "../src/config/load.ts";
import { createModelRuntime, loadModelFacts } from "../src/runtime/model.ts";
import { createColdSession } from "../src/runtime/session.ts";
import { ComputerUseClient } from "../src/runtime/computer-use-adapter.ts";
import { findWindow, readWindow } from "../src/probe/ui.ts";
import { resetDemo, startDemoEnvironment } from "../src/probe/env.ts";
import { TraceRecorder } from "../src/trace/recorder.ts";

const app = await loadAppConfig("demo-desktop-debounce");
const rules = await loadDenyRules();
const { config } = await loadModelFacts();
const env = await startDemoEnvironment(app);
console.log("started", { pid: env.appPid, exe: app.executable });
try {
  await resetDemo(app.api_base_url.replace(/\/$/, ""));
  const { runtime, model } = await createModelRuntime(config);
  const cold = await createColdSession(runtime, model);
  const trace = new TraceRecorder(`diag-${Date.now()}`, cold.session.sessionId, path.join(ROOT, "artifacts", "diag-window.jsonl"));
  const client = new ComputerUseClient(cold.session, rules, trace);
  const handle = await findWindow(client, app.window_title!);
  console.log("handle", handle);
  const raw0 = await readWindow(client, handle.address);
  const meta0 = JSON.stringify(raw0.raw.details).slice(0, 1200);
  console.log("raw0.text.head", raw0.raw.text.slice(0, 200).replace(/\n/g, " | "));
  console.log("raw0.details.head", meta0);
  const restored = await client.call("computer_window", { window: handle.address, action: "restore" });
  console.log("restore result:", JSON.stringify({ isError: restored.isError, text: restored.text.slice(0, 300), details: JSON.stringify(restored.details).slice(0, 500) }));
  await new Promise((r) => setTimeout(r, 1500));
  const raw1 = await readWindow(client, handle.address);
  console.log("after-restore read ok; elements", raw1.elements.length);
  console.log("raw1.details.head", JSON.stringify(raw1.raw.details).slice(0, 900));
  const phone = raw1.elements.find((e) => (e.automation_id ?? e.automationId) === "txt_phone");
  console.log("phone element", JSON.stringify(phone));
  const typed = await client.call("computer_type", { window: handle.address, target: phone?.hint ?? "1:c", text: "", replace: true, foreground: true });
  console.log("type result:", JSON.stringify({ isError: typed.isError, text: typed.text.slice(0, 500) }));
} finally {
  await env.stop();
  console.log("stopped");
}
