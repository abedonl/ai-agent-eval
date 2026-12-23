import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadAppConfig, loadDenyRules, ROOT } from "../config/load.ts";
import type { AppConfig } from "../config/schema.ts";
import { createModelRuntime, computeFrameworkPromptHash, loadModelFacts } from "../runtime/model.ts";
import { createColdSession } from "../runtime/session.ts";
import { installGatewayFetch, type GatewayAttempt } from "../runtime/gateway-fetch.ts";
import { ComputerUseClient, readComputerUsePackageInfo } from "../runtime/computer-use-adapter.ts";
import { sha256Hex } from "../util/hash.ts";
import { TraceRecorder } from "../trace/recorder.ts";
import { probeDesktop, probeModelFacts, probePackage } from "./static.ts";
import {
  findWindow,
  probeAdmission,
  probeDeny,
  probeForeground,
  probePhysical,
  probeSampling,
  probeSemantic,
  probeWindowReadable,
  readWindow,
} from "./ui.ts";
import { probeE2E } from "./e2e.ts";
import { startDemoEnvironment } from "./env.ts";
import { DEPENDENT_PROBES, failure, summarize } from "./gates.ts";
import type { ProbeReport, ProbeResult } from "./types.ts";

export interface RunProbeOptions {
  appId: string;
  desktop: "human" | "sandbox" | "remote-vm";
  skipE2e: boolean;
  out: string;
}

export async function runProbe(options: RunProbeOptions): Promise<ProbeReport> {
  const app: AppConfig = await loadAppConfig(options.appId);
  const rules = await loadDenyRules();
  const { config, facts } = await loadModelFacts();
  const pkg = await readComputerUsePackageInfo();
  // The gateway stalls or 5xxes individual requests; retry them at the HTTP layer before any probe runs.
  const restoreGatewayFetch = installGatewayFetch({
    baseUrl: config.base_url,
    attempts: Number(process.env.PI_EVAL_GATEWAY_ATTEMPTS ?? 5),
    attemptTimeoutMs: Number(process.env.PI_EVAL_GATEWAY_TIMEOUT_MS ?? 180_000),
    onAttempt: (info: GatewayAttempt) => {
      if (info.outcome === "retry") {
        console.error(`[gateway] attempt ${info.attempt} retry: ${info.error ?? `HTTP ${info.status}`}`);
      }
    },
  });

  const probes: ProbeResult[] = [probePackage(pkg), await probeModelFacts(facts, config), await probeDesktop(options.desktop)];
  const probeTracePath = path.join(ROOT, "artifacts", "probe", "probe-actions.jsonl");
  const e2eTracePath = path.join(ROOT, "artifacts", "probe", "e2e-trace.jsonl");
  let frameworkHash = await computeFrameworkPromptHash();
  const harnessVersion = sha256Hex(
    [
      "persona_version=none",
      `scenario_version=${app.id}/v1`,
      "prompt_template_version=framework-v1",
      "motor_version=0.1.0",
      `adapter_version=pi-agent-computer-use@${pkg.version}`,
      `judge_prompt_version=${facts.judge_prompt_version}`,
    ].join("|"),
  );

  let setupError: unknown;
  try {
    const env = await startDemoEnvironment(app);
    try {
      const { runtime, model } = await createModelRuntime(config);
      const cold = await createColdSession(runtime, model);
      try {
        // Harness-side actions (physical/foreground/deny probes) must land in a trace too:
        // denied and wrong_foreground are evidence, not just return values.
        await mkdir(path.dirname(probeTracePath), { recursive: true });
        const probeTrace = new TraceRecorder(`probe-${Date.now()}`, cold.session.sessionId, probeTracePath);
        const client = new ComputerUseClient(cold.session, rules, probeTrace);
        frameworkHash = await computeFrameworkPromptHash(
          cold.session
            .getAllTools()
            .filter((tool) => tool.name.startsWith("computer_") || tool.name === "tool_search")
            .map((tool) => ({ name: tool.name, parameters: tool.parameters })),
        );

        const handle = await findWindow(client, app.window_title!);
        let state = await readWindow(client, handle.address);
        probes.push(probeWindowReadable(handle, state));
        probes.push(probeAdmission(app, state));

        const guarded: Array<[string, string, () => Promise<ProbeResult>]> = [
          ["physical_readback", "physical 动作 + 应用自报回读", () => probePhysical(client, app, handle, state)],
          [
            "foreground_binding",
            "前台身份绑定（pid 集合）",
            async () => {
              const result = await probeForeground(client, app, handle, state);
              // The probe reads the window again; refresh refs so later probes use the same snapshot.
              state = await readWindow(client, handle.address);
              return result;
            },
          ],
          ["semantic_control", "semantic（UIA）对照", () => probeSemantic(client, handle)],
          ["deny_pre_dispatch", "拒绝层事前阻断", () => probeDeny(client, app, handle, state, rules)],
          ["signal_sampling", "event_stream 采样能力（backend_attempts）", () => probeSampling(app)],
        ];
        for (const [id, name, run] of guarded) {
          try {
            probes.push(await run());
          } catch (error) {
            probes.push(failure(id, name, error));
          }
        }

        const traceFile = e2eTracePath;
        await mkdir(path.dirname(traceFile), { recursive: true });
        probes.push(
          options.skipE2e
            ? {
                id: "e2e_min_run",
                name: "端到端最小 run",
                level: "hard",
                status: "skipped",
                evidence: { reason: "--skip-e2e" },
                notes: ["按参数跳过；硬门槛未验证"],
              }
            : await probeE2E({ session: cold.session, client, app, handle, facts, traceFile }),
        );
      } finally {
        cold.dispose();
      }
    } finally {
      await env.stop();
    }
  } catch (error) {
    setupError = error;
  } finally {
    restoreGatewayFetch();
  }

  for (const [id, name] of DEPENDENT_PROBES) {
    if (!probes.some((probe) => probe.id === id)) probes.push(failure(id, name, setupError ?? "probe did not run"));
  }

  const outPath = path.isAbsolute(options.out) ? options.out : path.join(ROOT, options.out);
  const allProbes: ProbeResult[] = [
    ...probes,
    {
      id: "probe_report",
      name: "probe-report.json",
      level: "hard",
      status: "pass",
      evidence: { out: outPath, traces: { probe_actions: probeTracePath, e2e: e2eTracePath } },
      notes: [
        "扩展加载只在 SDK 侧验证过；plan 要求的“官方 CLI 各加载一次”未单独执行，CLI 侧仅有自研 session-check",
      ],
    },
  ];
  const summary = summarize(allProbes);
  const report: ProbeReport = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    app_id: app.id,
    desktop_strategy: options.desktop,
    model: { ...facts },
    harness_version: harnessVersion,
    framework_prompt_hash: frameworkHash,
    computer_use: { ...pkg },
    framework_prompt_inputs: [
      "eval/config/framework-prompt.md",
      "computer_* tool schemas (canonical JSON)",
      "safety preamble (framework-prompt.md)",
    ],
    probes: allProbes,
    summary,
    passed: summary.passed,
  };

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  return report;
}
