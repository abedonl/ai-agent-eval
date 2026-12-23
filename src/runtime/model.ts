import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { loadModelConfig, CONFIG_DIR, ROOT } from "../config/load.ts";
import type { ModelConfig } from "../config/schema.ts";
import { canonicalJson, sha256Hex } from "../util/hash.ts";

/**
 * pi keeps auth/session state under ~/.pi/agent by default. The probe runs sandboxed with
 * write access only inside the workspace, and the credential store's lock file needs to be
 * writable, so pin the agent dir to the repo instead.
 */
export const AGENT_DIR = path.join(ROOT, ".pi-agent");

export interface ModelFacts {
  provider: string;
  api: string;
  base_url: string;
  reasoning: boolean;
  model_id: string;
  /** Which model.yaml profile produced this run; lets reports group runs by model choice. */
  model_profile: string;
  snapshot: string;
  temperature: number;
  top_p: number;
  max_tokens: number;
  seed: number | null;
  judge_enabled: boolean;
  judge_prompt_version: string;
  /** Configured independent judge model; null means the agent judges itself. */
  judge_model_id: string | null;
  confirmed: boolean;
  unresolved_env: string[];
  framework_prompt_hash: string;
  model_fingerprint: string;
}

/** Credentials never enter the fingerprint; only host + path, without a trailing slash. */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function computeModelFingerprint(input: {
  provider: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  modelId: string;
  snapshot: string;
  temperature: number;
  topP: number;
  maxTokens: number;
  seed: number | null;
}): string {
  return sha256Hex(
    canonicalJson([
      input.provider,
      input.api,
      normalizeBaseUrl(input.baseUrl),
      input.reasoning,
      input.modelId,
      input.snapshot,
      input.temperature,
      input.topP,
      input.maxTokens,
      input.seed,
    ]),
  );
}

/** framework_prompt_hash covers framework prompt + canonical tool schemas (plan §0.4 rule 8). */
export async function computeFrameworkPromptHash(toolSchemas: unknown[] = []): Promise<string> {
  const prompt = await readFile(path.join(CONFIG_DIR, "framework-prompt.md"), "utf8");
  return sha256Hex(prompt.trim() + "\n" + canonicalJson(toolSchemas));
}

export async function loadModelFacts(options: { profile?: string } = {}): Promise<{ config: ModelConfig; facts: ModelFacts }> {
  const { config, unresolved, profile } = await loadModelConfig(process.env, options);
  const facts: ModelFacts = {
    provider: config.provider,
    api: config.api,
    base_url: normalizeBaseUrl(config.base_url),
    reasoning: config.reasoning,
    model_id: config.model_id,
    model_profile: profile,
    snapshot: config.snapshot,
    temperature: config.temperature,
    top_p: config.top_p,
    max_tokens: config.max_tokens,
    seed: config.seed,
    judge_enabled: config.judge.enabled,
    judge_prompt_version: config.judge.prompt_version,
    judge_model_id: judgeModelSpec(config)?.id ?? null,
    confirmed: unresolved.length === 0,
    unresolved_env: unresolved,
    framework_prompt_hash: await computeFrameworkPromptHash(),
    model_fingerprint: computeModelFingerprint({
      provider: config.provider,
      api: config.api,
      baseUrl: config.base_url,
      reasoning: config.reasoning,
      modelId: config.model_id,
      snapshot: config.snapshot,
      temperature: config.temperature,
      topP: config.top_p,
      maxTokens: config.max_tokens,
      seed: config.seed,
    }),
  };
  return { config, facts };
}

/**
 * The optional cross-family judge model declared in `model.yaml` (`judge.model_id`).
 * Returns null when no independent judge is configured, or when switching provider without
 * its own credentials — in that case the caller falls back to self-review and says so.
 */
export function judgeModelSpec(config: ModelConfig): {
  provider: string;
  api: string;
  base_url: string;
  api_key: string;
  id: string;
  temperature: number;
  max_tokens: number;
  context_window: number;
  reasoning: boolean;
} | null {
  const judge = config.judge;
  if (!judge.model_id) return null;
  const provider = judge.provider ?? config.provider;
  const sameProvider = provider === config.provider;
  const base_url = judge.base_url ?? (sameProvider ? config.base_url : "");
  const api_key = judge.api_key ?? (sameProvider ? config.api_key : "");
  if (!base_url || !api_key) return null;
  return {
    provider,
    api: judge.api ?? config.api,
    base_url: normalizeBaseUrl(base_url),
    api_key,
    id: judge.model_id,
    temperature: judge.temperature ?? config.temperature,
    max_tokens: judge.max_tokens ?? config.max_tokens,
    context_window: judge.context_window ?? config.context_window,
    reasoning: false,
  };
}

/** Registers a single-model OpenAI-compatible provider; secrets are resolved from env at request time. */
export async function createModelRuntime(
  config: ModelConfig,
): Promise<{ runtime: ModelRuntime; model: Model<Api>; judgeModel?: Model<Api> }> {
  // Must be set before ModelRuntime.create(): it opens the credential store under the agent dir.
  process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
  await mkdir(AGENT_DIR, { recursive: true });
  const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
  const modelSpec = (input: {
    id: string;
    api: string;
    reasoning: boolean;
    temperature: number;
    max_tokens: number;
    context_window: number;
  }) => ({
    id: input.id,
    name: input.id,
    api: input.api as Api,
    reasoning: input.reasoning,
    input: ["text", "image"] as Array<"text" | "image">,
    cost: {
      input: config.cost_usd_per_mtok.input,
      output: config.cost_usd_per_mtok.output,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: input.context_window,
    maxTokens: input.max_tokens,
    samplingParams: { temperature: input.temperature, top_p: config.top_p },
  });
  const judge = judgeModelSpec(config);
  const sameProvider = judge !== null && judge.provider === config.provider;
  runtime.registerProvider(config.provider, {
    name: config.provider,
    baseUrl: config.base_url,
    apiKey: config.api_key,
    api: config.api as Api,
    models: [
      modelSpec({
        id: config.model_id,
        api: config.api,
        reasoning: config.reasoning,
        temperature: config.temperature,
        max_tokens: config.max_tokens,
        context_window: config.context_window,
      }),
      ...(sameProvider && judge
        ? [modelSpec({
            id: judge.id,
            api: judge.api,
            reasoning: judge.reasoning,
            temperature: judge.temperature,
            max_tokens: judge.max_tokens,
            context_window: judge.context_window,
          })]
        : []),
    ],
  });
  const model = runtime.getModel(config.provider, config.model_id);
  if (!model) throw new Error(`Model ${config.provider}/${config.model_id} not registered`);

  let judgeModel: Model<Api> | undefined;
  if (judge) {
    if (!sameProvider) {
      runtime.registerProvider(judge.provider, {
        name: judge.provider,
        baseUrl: judge.base_url,
        apiKey: judge.api_key,
        api: judge.api as Api,
        models: [modelSpec({
          id: judge.id,
          api: judge.api,
          reasoning: judge.reasoning,
          temperature: judge.temperature,
          max_tokens: judge.max_tokens,
          context_window: judge.context_window,
        })],
      });
    }
    judgeModel = runtime.getModel(judge.provider, judge.id) ?? undefined;
  }
  return { runtime, model, judgeModel };
}
