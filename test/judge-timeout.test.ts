import { describe, expect, it } from "vitest";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { judgeScenario } from "../src/oracle/judge.ts";

const agentModel = { id: "fake-agent", provider: "fake" } as unknown as Model<Api>;
const scenario = {
  goal_judge: {
    enabled: true,
    prompt_version: "none" as const,
    model: "same_as_agent",
    diagnostic_only: false,
    consistency: "single" as const,
  },
};
const judgeInput = {
  goal: "在首页搜索并看到结果",
  app: { id: "web-demo", feature: "search" },
  agentFinalText: "已完成",
};

describe("judgeScenario timeout", () => {
  it("returns an outage error instead of waiting forever on a stuck gateway", async () => {
    const runtime = {
      complete: () => new Promise(() => {}),
    } as unknown as ModelRuntime;
    const started = Date.now();
    const result = await judgeScenario({ runtime, agentModel, judge: judgeInput, scenario, timeoutMs: 40 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.achieved).toBe(false);
    expect(result.error).toContain("judge 超时");
    expect(result.usage).toBeNull();
  });
});
