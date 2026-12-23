import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import feedbackExtension, { resetFeedbackWriter } from "../src/feedback/extension.ts";
import { MAX_FEEDBACK_PER_RUN, type FeedbackRecord } from "../src/feedback/schema.ts";

interface CapturedTool {
  name: string;
  execute: (id: string, params: Record<string, unknown>) => Promise<{
    content: Array<{ type: string; text: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  }>;
}

let dirs: string[] = [];
let file: string;
let tool: CapturedTool;

async function register(): Promise<void> {
  const captured: CapturedTool[] = [];
  const pi = {
    registerTool: (definition: CapturedTool) => {
      captured.push(definition);
    },
  } as unknown as Parameters<typeof feedbackExtension>[0];
  feedbackExtension(pi);
  tool = captured[0]!;
}

beforeEach(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "eval-feedback-tool-"));
  dirs.push(dir);
  file = path.join(dir, "run", "feedback.jsonl");
  process.env.PI_EVAL_FEEDBACK_FILE = file;
  process.env.PI_EVAL_APP = "demo-desktop";
  process.env.PI_EVAL_SCENARIO = "desktop-order-create";
  process.env.PI_EVAL_PERSONA = "p-1";
  process.env.PI_EVAL_STEP = "6";
  process.env.PI_EVAL_SURFACE = "订单表单";
  resetFeedbackWriter();
  await register();
});

afterEach(async () => {
  for (const name of ["PI_EVAL_FEEDBACK_FILE", "PI_EVAL_APP", "PI_EVAL_SCENARIO", "PI_EVAL_PERSONA", "PI_EVAL_STEP", "PI_EVAL_SURFACE"]) {
    delete process.env[name];
  }
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  dirs = [];
});

async function readLines(): Promise<FeedbackRecord[]> {
  try {
    return (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as FeedbackRecord);
  } catch {
    return [];
  }
}

describe("note_feedback tool", () => {
  it("registers a tool named note_feedback", () => {
    expect(tool.name).toBe("note_feedback");
  });

  it("writes one jsonl line carrying step, surface and app context", async () => {
    const result = await tool.execute("call-1", {
      kind: "friction",
      summary: "提交后没有任何成功提示",
      detail: "点击提交后页面没有变化，只能去订单列表确认",
      suggestion: "提交后显示订单号和成功提示",
      where: "订单表单",
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain("已记录第 1 条");

    const records = await readLines();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      kind: "friction",
      severity: "major",
      summary: "提交后没有任何成功提示",
      app: "demo-desktop",
      scenario_id: "desktop-order-create",
      step: 6,
      surface: "订单表单",
      where: "订单表单",
    });
    expect(records[0]!.feedback_id).toMatch(/^FB-[0-9a-f]{10}$/);
  });

  it("does not store the same requirement twice in one run", async () => {
    await tool.execute("call-1", { kind: "friction", summary: "提交后没有反馈" });
    const second = await tool.execute("call-2", { kind: "friction", summary: "提交后 没有反馈！" });
    expect(second.details?.duplicate).toBe(true);
    expect(await readLines()).toHaveLength(1);
  });

  it("caps a run at MAX_FEEDBACK_PER_RUN unique notes", async () => {
    for (let index = 0; index < MAX_FEEDBACK_PER_RUN; index += 1) {
      await tool.execute(`call-${index}`, { kind: "feature", summary: `想要功能 ${index}` });
    }
    const overflow = await tool.execute("call-last", { kind: "feature", summary: "第 9 条" });
    expect(overflow.details?.capped).toBe(true);
    expect(await readLines()).toHaveLength(MAX_FEEDBACK_PER_RUN);
  });

  it("rejects a blank summary instead of writing an empty requirement", async () => {
    const result = await tool.execute("call-1", { kind: "friction", summary: "   " });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("summary");
    expect(await readLines()).toHaveLength(0);
  });
});
