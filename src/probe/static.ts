import type { PackageInfo } from "../runtime/computer-use-adapter.ts";
import type { ModelFacts } from "../runtime/model.ts";
import type { ModelConfig } from "../config/schema.ts";
import type { DesktopStrategy } from "../runtime/desktop-strategy.ts";
import { getForegroundInfo } from "../runtime/desktop-strategy.ts";
import type { ProbeResult } from "./types.ts";

export function probePackage(info: PackageInfo): ProbeResult {
  const pinned = info.version === "0.2.0";
  const status = pinned && info.integrity_matches ? "pass" : "fail";
  return {
    id: "package_pin",
    name: "0.2.0 版本与 tarball integrity",
    level: "hard",
    status,
    evidence: { ...info },
    notes: [
      pinned ? "版本精确锁定 0.2.0" : `版本漂移：${info.version}`,
      info.integrity_matches ? "tarball sha512 与锁文件一致" : "integrity 不一致或 tarball 缺失",
    ],
  };
}

export async function probeModelFacts(facts: ModelFacts, config: ModelConfig): Promise<ProbeResult> {
  if (!facts.confirmed) {
    return {
      id: "model_facts",
      name: "模型事实与指纹",
      level: "hard",
      status: "fail",
      evidence: { ...facts },
      notes: [`未确认的环境变量：${facts.unresolved_env.join(", ")}；model_fingerprint 不可作为基线`],
    };
  }
  const base = config.base_url.replace(/\/$/, "");
  // The gateway speaks either protocol; the SDK appends /v1/messages for Anthropic and
  // /chat/completions for OpenAI, so base_url must not already include /v1 in the Anthropic case.
  const anthropic = config.api === "anthropic-messages";
  let servedModel: string | null = null;
  let httpStatus = 0;
  let error: string | undefined;
  try {
    const response = await fetch(anthropic ? `${base}/v1/messages` : `${base}/chat/completions`, {
      method: "POST",
      headers: anthropic
        ? {
            "content-type": "application/json",
            "x-api-key": config.api_key,
            "anthropic-version": "2023-06-01",
          }
        : { "content-type": "application/json", authorization: `Bearer ${config.api_key}` },
      body: JSON.stringify(
        anthropic
          ? { model: config.model_id, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }
          : {
              model: config.model_id,
              messages: [{ role: "user", content: "ping" }],
              max_tokens: 1,
              temperature: 0,
            },
      ),
      // No per-request abort here: installGatewayFetch bounds each attempt and retries stalls.
    });
    httpStatus = response.status;
    const body = (await response.json()) as { model?: string };
    servedModel = body.model ?? null;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  // snapshot 允许写法：完全同名，或 `<served>@<date>` 的带日期别名。
  const aliasMatches =
    servedModel !== null &&
    (servedModel === facts.snapshot || facts.snapshot.startsWith(`${servedModel}@`));
  const pass = facts.confirmed && httpStatus === 200 && aliasMatches;
  const notes: string[] = [];
  if (!facts.confirmed) notes.push(`未确认的环境变量：${facts.unresolved_env.join(", ")}；model_fingerprint 不可作为基线`);
  if (httpStatus !== 200) notes.push(`网关调用失败：${error ?? `HTTP ${httpStatus}`}`);
  if (servedModel && !aliasMatches) {
    notes.push(`实际服务模型 ${servedModel} != snapshot ${facts.snapshot}；别名在漂移，model_fingerprint 不可信`);
  }
  if (pass) notes.push("环境变量已确认，网关可调用，snapshot 与实际服务模型一致");
  return {
    id: "model_facts",
    name: "模型事实与指纹",
    level: "hard",
    status: pass ? "pass" : "fail",
    evidence: { ...facts, served_model: servedModel, http_status: httpStatus, error },
    notes,
  };
}

export async function probeDesktop(strategy: DesktopStrategy): Promise<ProbeResult> {
  if (strategy !== "human") {
    return {
      id: "desktop_strategy",
      name: "桌面策略",
      level: "soft",
      status: "skipped",
      evidence: { strategy },
      notes: [`Phase 0 默认人类桌面；${strategy} 需单独 probe 后启用`],
    };
  }
  const foreground = await getForegroundInfo();
  return {
    id: "desktop_strategy",
    name: "桌面策略",
    level: "soft",
    status: "pass",
    evidence: { strategy, interactive: process.env.SESSIONNAME !== "Services", foreground },
    notes: [
      "人类桌面：同一桌面 UIA + 前台输入可回读",
      "Sandbox 对照未实跑：同一 probe 尚未在 Sandbox 桌面各跑一次，按 §6.1 软门槛降级，不据此断言 Sandbox 可用",
    ],
  };
}
