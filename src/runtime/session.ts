import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ROOT } from "../config/load.ts";
import { AGENT_DIR } from "./model.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

const require = createRequire(import.meta.url);
export const COMPUTER_USE_EXTENSION = require.resolve("pi-agent-computer-use/src/index.ts");
/** Registers web_* only when the harness sets PI_EVAL_WEB=1 for the run. */
export const WEB_EXTENSION = fileURLToPath(new URL("../web/web-extension.ts", import.meta.url));
/** note_feedback: the agent records UX friction / missing features while it works. */
export const FEEDBACK_EXTENSION = fileURLToPath(new URL("../feedback/extension.ts", import.meta.url));
/** Deferred computer_* tools are only reachable through tool_search, which is a bundled extension. */
function resolveCodingAgentEntry(): string {
  // Vite SSR (Vitest) does not implement import.meta.resolve; in that case the
  // package is still a direct dependency installed under the project root.
  if (typeof import.meta.resolve === "function") {
    return fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
  }
  return path.join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "index.js");
}
const TOOL_SEARCH_EXTENSION = path.join(
  path.dirname(resolveCodingAgentEntry()),
  "extensions",
  "tool-search",
  "index.js",
);

export interface ColdSession {
  session: AgentSession;
  toolNames: string[];
  dispose(): void;
}

/**
 * Every run gets a brand-new in-memory session: no history, no reuse.
 * The computer-use extension is loaded from the pinned package.
 */
export async function createColdSession(
  runtime: ModelRuntime,
  model: Model<Api>,
  extraExtensions: string[] = [],
): Promise<ColdSession> {
  const frameworkPrompt = await readFile(path.join(ROOT, "eval", "config", "framework-prompt.md"), "utf8");
  const loader = new DefaultResourceLoader({
    cwd: ROOT,
    agentDir: AGENT_DIR,
    systemPrompt: frameworkPrompt,
    additionalExtensionPaths: [COMPUTER_USE_EXTENSION, TOOL_SEARCH_EXTENSION, WEB_EXTENSION, FEEDBACK_EXTENSION, ...extraExtensions],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  // The gateway answers "overloaded" often enough that the default retry budget gives up mid-run.
  // Provider timeouts stay generous: installGatewayFetch already bounds and retries each HTTP attempt.
  const settingsManager = SettingsManager.inMemory({
    retry: {
      enabled: true,
      maxRetries: Number(process.env.PI_EVAL_AGENT_RETRIES ?? 8),
      baseDelayMs: 2000,
      maxAgentDelayMs: 60_000,
      provider: { timeoutMs: 300_000, maxRetries: 1, maxRetryDelayMs: 5000 },
    },
  });
  const { session, extensionsResult } = await createAgentSession({
    cwd: ROOT,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    sessionManager: SessionManager.inMemory(ROOT),
    resourceLoader: loader,
    settingsManager,
    noTools: "builtin",
  });
  if (extensionsResult.errors.length) {
    session.dispose();
    throw new Error(`Extension load failed: ${JSON.stringify(extensionsResult.errors)}`);
  }
  // Bind in print mode: this emits session_start, which is when the extension registers computer_* tools.
  await session.bindExtensions({
    mode: "print",
    onError: (error) => console.error(`Extension error: ${error.extensionPath}:`, error.error),
  });
  const allTools = session.getAllTools().map((tool) => tool.name);
  const toolNames = allTools.filter((name) => name.startsWith("computer_"));
  if (!toolNames.length) {
    session.dispose();
    throw new Error(
      `computer-use extension registered no computer_* tools; loaded extensions=${extensionsResult.extensions.length}; tools=${allTools.join(",") || "none"}`,
    );
  }
  // Only tool_search stays active: computer_* are deferred and reachable through it.
  session.setActiveToolsByName(["tool_search"]);
  return { session, toolNames, dispose: () => session.dispose() };
}
