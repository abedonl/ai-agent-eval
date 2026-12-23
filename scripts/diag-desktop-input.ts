/**
 * Diagnostic only: which delivery path actually reaches the demo app's KeyInput?
 * The app reports keys_seen with every submit attempt, so this reads the app's own
 * counter instead of guessing from a UIA value that a custom-painted control cannot expose.
 */
import { loadAppConfig, loadDenyRules } from "../src/config/load.ts";
import { loadModelFacts, createModelRuntime } from "../src/runtime/model.ts";
import { createColdSession } from "../src/runtime/session.ts";
import { ComputerUseClient } from "../src/runtime/computer-use-adapter.ts";
import { startDemoEnvironment } from "../src/probe/env.ts";
import { findWindow, readWindow, elementByAutomationId } from "../src/probe/ui.ts";

const app = await loadAppConfig("demo-desktop");
const rules = await loadDenyRules();
const { config } = await loadModelFacts();
const env = await startDemoEnvironment(app);
const api = app.api_base_url.replace(/\/$/, "");
let cold: Awaited<ReturnType<typeof createColdSession>> | undefined;

const PHONE = "13800138000";

interface Attempt {
  phone: string;
  keys_seen: number;
  keys_dropped: number;
  accepted: boolean;
  error?: string;
}

async function reset() {
  await fetch(`${api}/api/reset`, { method: "POST" });
}

async function attempts(): Promise<Attempt[]> {
  const body = await fetch(`${api}/api/attempts`).then((r) => r.json() as Promise<{ attempts: Attempt[] }>);
  return body.attempts;
}

try {
  const { runtime, model } = await createModelRuntime(config);
  cold = await createColdSession(runtime, model);
  const client = new ComputerUseClient(cold.session, rules);
  const handle = await findWindow(client, app.window_title!);
  let state = await readWindow(client, handle.address);

  const phone = () => elementByAutomationId(state.elements, "txt_phone");
  const submit = () => elementByAutomationId(state.elements, "btn_submit");

  const submitAndRead = async (label: string) => {
    state = await readWindow(client, handle.address);
    await client.call("computer_click", { window: handle.address, target: submit()!.hint, foreground: true });
    await new Promise((r) => setTimeout(r, 1500));
    const rows = await attempts();
    const last = rows.at(-1);
    console.log(
      `${label}: phone=${JSON.stringify(last?.phone)} keys_seen=${last?.keys_seen} keys_dropped=${last?.keys_dropped} `
      + `accepted=${last?.accepted} error=${JSON.stringify(last?.error ?? null)}`,
    );
    return last;
  };

  // A) exactly what probePhysical does today: background type, no focus taken.
  await reset();
  await client.call("computer_type", { window: handle.address, target: phone()!.hint, text: PHONE, delay_ms: 10 });
  await new Promise((r) => setTimeout(r, 600));
  await submitAndRead("A background type");

  // B) focus the field with a real click, then type with foreground:true.
  await reset();
  state = await readWindow(client, handle.address);
  await client.call("computer_click", { window: handle.address, target: phone()!.hint, foreground: true });
  await new Promise((r) => setTimeout(r, 300));
  state = await readWindow(client, handle.address);
  await client.call("computer_type", {
    window: handle.address,
    target: phone()!.hint,
    text: PHONE,
    delay_ms: 20,
    foreground: true,
  });
  await new Promise((r) => setTimeout(r, 600));
  await submitAndRead("B click+foreground type");

  // C) focus with a click, then type in the background (no focus hand-back).
  await reset();
  state = await readWindow(client, handle.address);
  await client.call("computer_click", { window: handle.address, target: phone()!.hint, foreground: true });
  await new Promise((r) => setTimeout(r, 300));
  state = await readWindow(client, handle.address);
  await client.call("computer_type", { window: handle.address, target: phone()!.hint, text: PHONE, delay_ms: 20 });
  await new Promise((r) => setTimeout(r, 600));
  await submitAndRead("C click+background type");

  // D) keystrokes one at a time through computer_press, focused by click.
  await reset();
  state = await readWindow(client, handle.address);
  await client.call("computer_click", { window: handle.address, target: phone()!.hint, foreground: true });
  for (const ch of PHONE) {
    await client.call("computer_press", { window: handle.address, key: ch, foreground: true });
    await new Promise((r) => setTimeout(r, 40));
  }
  await new Promise((r) => setTimeout(r, 600));
  await submitAndRead("D per-key press");
} finally {
  cold?.dispose();
  await env.stop();
}
