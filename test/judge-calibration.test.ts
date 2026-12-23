import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { Api } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  calibrationMarkdown,
  cohenKappa,
  confusionMatrix,
  MIN_USEFUL_SAMPLE,
  observedAgreement,
  pabak,
  scoreCalibration,
  type CalibrationCaseResult,
} from "../src/judge/calibration.ts";
import {
  goldenInputFromPayload,
  harvestCandidates,
  loadGoldenCases,
  toJudgeInput,
} from "../src/judge/calibrate.ts";
import { judgeScenario, renderPayload, resolveJudgeModel, type JudgeInput } from "../src/oracle/judge.ts";
import { deriveRunVerdict } from "../src/run/explore.ts";

const matrixOf = (tp: number, fp: number, tn: number, fn: number) =>
  confusionMatrix([
    ...Array.from({ length: tp }, (_, index) => ({ id: `tp${index}`, label: "achieved" as const, judge: true })),
    ...Array.from({ length: fp }, (_, index) => ({ id: `fp${index}`, label: "not_achieved" as const, judge: true })),
    ...Array.from({ length: tn }, (_, index) => ({ id: `tn${index}`, label: "not_achieved" as const, judge: false })),
    ...Array.from({ length: fn }, (_, index) => ({ id: `fn${index}`, label: "achieved" as const, judge: false })),
  ]);

describe("judge calibration metrics", () => {
  it("counts the confusion matrix by human label, not by judge output", () => {
    expect(matrixOf(8, 1, 9, 2)).toEqual({ tp: 8, fp: 1, tn: 9, fn: 2, n: 20 });
  });

  it("computes Cohen's kappa against chance agreement", () => {
    // po = 17/20 = .85; human 50% achieved, judge 45% achieved → pe = .5 → κ = .7
    const matrix = matrixOf(8, 1, 9, 2);
    expect(observedAgreement(matrix)).toBeCloseTo(0.85, 6);
    expect(cohenKappa(matrix)).toBeCloseTo(0.7, 6);
    expect(pabak(matrix)).toBeCloseTo(0.7, 6);
  });

  it("gives kappa 0 when the judge is right half the time on a balanced set", () => {
    // A judge that always says "achieved" scores 50% raw agreement on a 50/50 set: no skill.
    const matrix = matrixOf(5, 5, 0, 0);
    expect(observedAgreement(matrix)).toBeCloseTo(0.5, 6);
    expect(cohenKappa(matrix)).toBe(0);
  });

  it("returns null instead of 0 when kappa is undefined", () => {
    const matrix = matrixOf(0, 0, 0, 0);
    expect(cohenKappa(matrix)).toBeNull();
    // Every case has the same label: chance agreement is 1, so κ has no denominator.
    expect(cohenKappa(matrixOf(5, 0, 0, 0))).toBeNull();
  });

  it("reports precision, recall and specificity separately", () => {
    const report = scoreCalibration({
      prompt_version: "judge-3",
      model_id: "m",
      same_family: false,
      consistency: "single",
      min_kappa: 0.75,
      cases: caseResults(8, 1, 9, 2),
    });
    expect(report.metrics.precision).toBeCloseTo(8 / 9, 6);
    expect(report.metrics.recall).toBeCloseTo(0.8, 6);
    expect(report.metrics.specificity).toBeCloseTo(0.9, 6);
  });
});

function caseResults(tp: number, fp: number, tn: number, fn: number): CalibrationCaseResult[] {
  const rows: CalibrationCaseResult[] = [];
  const push = (count: number, label: "achieved" | "not_achieved", judge: boolean, tag: string) => {
    for (let index = 0; index < count; index += 1) {
      rows.push({
        id: `${tag}${index}`,
        label,
        judge_achieved: judge,
        reasons: [],
        matches: label === (judge ? "achieved" : "not_achieved"),
      });
    }
  };
  push(tp, "achieved", true, "tp");
  push(fp, "not_achieved", true, "fp");
  push(tn, "not_achieved", false, "tn");
  push(fn, "achieved", false, "fn");
  return rows;
}

describe("calibration verdict", () => {
  const base = {
    prompt_version: "judge-3",
    model_id: "m",
    same_family: false,
    consistency: "single" as const,
    min_kappa: 0.75,
  };

  it("passes when kappa clears the threshold on a usable sample", () => {
    const report = scoreCalibration({ ...base, cases: caseResults(20, 2, 20, 2) });
    expect(report.totals.scored).toBeGreaterThanOrEqual(MIN_USEFUL_SAMPLE);
    expect(report.metrics.kappa).toBeGreaterThan(0.75);
    expect(report.verdict).toBe("ok");
  });

  it("fails when kappa is below the threshold", () => {
    // Judge is right often enough to look good, wrong often enough that κ collapses.
    const report = scoreCalibration({ ...base, cases: caseResults(10, 10, 12, 8) });
    expect(report.verdict).toBe("below_threshold");
  });

  it("refuses to conclude anything from a small sample", () => {
    const report = scoreCalibration({ ...base, cases: caseResults(6, 0, 3, 0) });
    expect(report.metrics.kappa).toBe(1);
    expect(report.verdict).toBe("insufficient_sample");
    expect(report.warnings.join()).toContain("少于 30");
  });

  it("says not_scored when nothing could be scored", () => {
    const report = scoreCalibration({
      ...base,
      cases: [{ id: "p1", label: "pending", judge_achieved: null, reasons: [], matches: null }],
    });
    expect(report.verdict).toBe("not_scored");
    expect(report.totals.pending).toBe(1);
  });

  it("marks a dry run so an empty report is never read as a green result", () => {
    const report = scoreCalibration({ ...base, dry_run: true, cases: [] });
    expect(report.verdict).toBe("dry_run");
    expect(report.warnings[0]).toContain("dry-run");
  });

  it("warns when the judge reviews its own agent", () => {
    const report = scoreCalibration({ ...base, same_family: true, cases: caseResults(6, 0, 3, 0) });
    expect(report.warnings.join()).toContain("自我复核");
  });

  it("counts consistency disagreements as findings", () => {
    const cases = caseResults(6, 0, 3, 0).map((item, index) => (
      index === 0 ? { ...item, agreement: "disagree" as const, second_achieved: false } : item
    ));
    const report = scoreCalibration({ ...base, cases });
    expect(report.totals.disagreement).toBe(1);
    expect(report.warnings.join()).toContain("两次判定不一致");
    // Wording must not pin the cause on the rubric: a reordered payload can also make the
    // model itself unstable. The hint tells the reader how to tell the two apart.
    expect(report.warnings.join()).toContain("字段顺序敏感");
  });
});

describe("golden set loading", () => {
  async function writeSet(files: Record<string, string>) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "judge-golden-"));
    for (const [name, body] of Object.entries(files)) await writeFile(path.join(dir, name), body, "utf8");
    return dir;
  }

  const validCase = `
cases:
  - id: c1
    label: achieved
    input:
      goal: 提交订单后应显示订单号
      app: { id: demo-desktop, feature: order.create }
      elements:
        - { role: Text, name: 订单号, value: ORD-1 }
`;

  it("loads and validates YAML cases", async () => {
    const dir = await writeSet({ "a.yaml": validCase });
    const loaded = await loadGoldenCases(dir);
    expect(loaded.cases).toHaveLength(1);
    expect(loaded.cases[0]!.label).toBe("achieved");
  });

  it("rejects a case with no end state instead of scoring an empty payload", async () => {
    const dir = await writeSet({
      "bad.yaml": `
cases:
  - id: c1
    label: achieved
    input:
      goal: g
      app: { id: a, feature: f }
`,
    });
    await expect(loadGoldenCases(dir)).rejects.toThrow(/bad\.yaml 校验失败/);
  });

  it("rejects duplicate case ids across files", async () => {
    const dir = await writeSet({ "a.yaml": validCase, "b.yaml": validCase });
    await expect(loadGoldenCases(dir)).rejects.toThrow(/重复/);
  });

  it("names the file when the YAML itself is broken", async () => {
    const dir = await writeSet({ "broken.yaml": "cases: [\n" });
    await expect(loadGoldenCases(dir)).rejects.toThrow(/broken\.yaml 解析失败/);
  });

  it("reports a missing directory as a configuration error", async () => {
    await expect(loadGoldenCases(path.join(os.tmpdir(), "does-not-exist-judge"))).rejects.toThrow(/不存在/);
  });

  it("defaults every case to pending when the label is missing", async () => {
    const dir = await writeSet({
      "h.yaml": `
cases:
  - id: c1
    input:
      goal: g
      app: { id: a, feature: f }
      page: { url: "http://x/", text: "hi" }
`,
    });
    const loaded = await loadGoldenCases(dir);
    expect(loaded.cases[0]!.label).toBe("pending");
  });
});

const sampleInput: JudgeInput = {
  goal: "提交订单后应显示订单号",
  app: { id: "demo-desktop", feature: "order.create", window_title: "Demo Order" },
  elements: [
    { role: "Text", name: "订单号", value: "ORD-1", automationId: "txt_order_no" },
  ] as unknown as JudgeInput["elements"],
  backend: { orders_total: 1 },
  agentFinalText: "已完成",
  observed_changes: [{ step: 1, action: "点击 提交订单", text_after: "订单号：ORD-1" }],
};

describe("judge payload", () => {
  it("reverses key order without changing any value", () => {
    const normal = JSON.parse(renderPayload(sampleInput, { boundary: false })) as Record<string, unknown>;
    const reversed = JSON.parse(renderPayload(sampleInput, { reversed: true, boundary: false })) as Record<string, unknown>;
    expect(Object.keys(reversed)).toEqual(Object.keys(normal).reverse());
    expect(reversed.goal).toBe(normal.goal);
    expect(reversed.backend_snapshot).toEqual(normal.backend_snapshot);
    expect(reversed.final_ui_elements).toEqual(normal.final_ui_elements);
  });

  it("says the order changed but the criteria did not", () => {
    const framed = renderPayload(sampleInput, { reversed: true, framing: true, boundary: false });
    expect(framed.startsWith("（同一终态的另一份快照")).toBe(true);
    expect(framed).toContain("判定标准与结论口径完全不变");
  });

  it("round-trips a saved payload back into a golden input", () => {
    const payload = JSON.parse(renderPayload(sampleInput, { boundary: false })) as unknown;
    const input = goldenInputFromPayload(payload);
    expect(input?.goal).toBe(sampleInput.goal);
    expect(input?.app.id).toBe("demo-desktop");
    expect(input?.elements).toHaveLength(1);
    expect(input?.agent_final_text).toBe("已完成");
  });

  it("refuses a payload that has no goal or app", () => {
    expect(goldenInputFromPayload({ app: { id: "a" } })).toBeNull();
    expect(goldenInputFromPayload(null)).toBeNull();
  });

  it("converts a golden case into the judge payload shape", () => {
    const input = toJudgeInput({
      id: "c1",
      label: "achieved",
      input: {
        goal: "g",
        app: { id: "a", feature: "f" },
        page: { url: "http://x/", title: "t", text: "body", alerts: [] },
        agent_final_text: "done",
      },
    });
    expect(input.page?.text).toBe("body");
    expect(input.agentFinalText).toBe("done");
  });
});

function fakeMessage(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
  } as unknown as AssistantMessage;
}

const agentModel = { id: "agent-model", provider: "gw" } as unknown as Model<Api>;
const judgeModel = { id: "judge-model", provider: "gw" } as unknown as Model<Api>;

function fakeRuntime(answers: string[]): { runtime: ModelRuntime; calls: string[] } {
  const calls: string[] = [];
  let index = 0;
  const runtime = {
    complete: async (_model: unknown, options: { messages: Array<{ content: string }> }) => {
      calls.push(options.messages[0]!.content);
      const answer = answers[Math.min(index, answers.length - 1)]!;
      index += 1;
      return fakeMessage(answer);
    },
    getModel: () => null,
  } as unknown as ModelRuntime;
  return { runtime, calls };
}

const yes = '{"achieved": true, "reasons": ["订单号可见"], "evidence": ["ORD-1"]}';
const no = '{"achieved": false, "reasons": ["没有订单号"], "evidence": []}';

describe("judge consistency pass", () => {
  const scenario = { goal_judge: { enabled: true, prompt_version: 1, model: "same_as_agent", diagnostic_only: false, consistency: "single" as const } };

  it("runs once and reports single when consistency is not requested", async () => {
    const { runtime, calls } = fakeRuntime([yes]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario });
    expect(calls).toHaveLength(1);
    expect(result.agreement).toBe("single");
    expect(result.achieved).toBe(true);
    expect(result.second).toBeUndefined();
  });

  it("judges twice from a reordered payload and records agreement", async () => {
    const { runtime, calls } = fakeRuntime([yes, yes]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario, consistency: "double" });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("同一终态的另一份快照");
    expect(result.agreement).toBe("agree");
    expect(result.second?.achieved).toBe(true);
  });

  it("records a disagreement instead of silently picking a verdict", async () => {
    const { runtime } = fakeRuntime([yes, no]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario, consistency: "double" });
    expect(result.agreement).toBe("disagree");
    // The first verdict is kept as the raw judgement; the outcome is decided by agreement.
    expect(result.achieved).toBe(true);
    expect(result.second?.achieved).toBe(false);
  });

  it("reports a single verdict when the second pass fails, not a fake agreement", async () => {
    const { runtime } = fakeRuntime([yes, "not json at all"]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario, consistency: "double" });
    expect(result.agreement).toBe("single");
    expect(result.second_error).toBeTruthy();
  });

  it("retries an empty gateway response instead of treating it as a final verdict", async () => {
    const { runtime, calls } = fakeRuntime(["", "", yes]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario });
    expect(result.achieved).toBe(true);
    expect(result.error).toBeUndefined();
    expect(calls).toHaveLength(3); // 两次空响应后第三次拿到 JSON
  });

  it("marks self-review when judge and agent share a model", async () => {
    const { runtime } = fakeRuntime([yes]);
    const result = await judgeScenario({ runtime, agentModel, judge: sampleInput, scenario });
    expect(result.same_family).toBe(true);
  });

  it("uses the registered judge model and marks it independent", async () => {
    const { runtime } = fakeRuntime([yes]);
    const result = await judgeScenario({ runtime, agentModel, judgeModel, judge: sampleInput, scenario });
    expect(result.model_id).toBe("judge-model");
    expect(result.same_family).toBe(false);
  });

  it("flags a fallback when the scenario asks for an unregistered model", async () => {
    const { runtime } = fakeRuntime([yes]);
    const result = await judgeScenario({
      runtime,
      agentModel,
      judge: sampleInput,
      scenario: { goal_judge: { ...scenario.goal_judge, model: "another-model" } },
    });
    expect(result.model_fallback).toBe(true);
    expect(result.model_id).toBe("agent-model");
  });

  it("resolves the judge model in a documented precedence order", () => {
    const { runtime } = fakeRuntime([yes]);
    const requested = resolveJudgeModel({ runtime, agentModel, judgeModel, requested: "another" });
    expect(requested.modelId).toBe("judge-model");
    expect(requested.fallback).toBe(true);
    const same = resolveJudgeModel({ runtime, agentModel, judgeModel, requested: "same_as_agent" });
    expect(same.modelId).toBe("judge-model");
    const self = resolveJudgeModel({ runtime, agentModel, requested: "same_as_agent" });
    expect(self.modelId).toBe("agent-model");
  });
});

describe("verdict on judge disagreement", () => {
  const judge = (achieved: boolean, agreement: "agree" | "disagree") => ({
    achieved,
    agreement,
    reasons: [],
    evidence: [],
    model_id: "m",
    prompt_version: "judge-3",
    second: { achieved: !achieved, reasons: [] },
  });

  it("leaves a goal_judge run undecided instead of failing it", () => {
    const verdict = deriveRunVerdict({
      oracle: "goal_judge",
      hardOk: true,
      judge: judge(true, "disagree"),
      timedOut: false,
      finalText: "已完成",
    });
    expect(verdict.product_verdict).toBe("unknown");
    expect(verdict.harness_status).toBe("completed");
    expect(verdict.harness_reason).toContain("两次判定不一致");
  });

  it("still fails `both` when a hard assert failed", () => {
    const verdict = deriveRunVerdict({
      oracle: "both",
      hardOk: false,
      judge: judge(true, "disagree"),
      timedOut: false,
      finalText: "已完成",
    });
    expect(verdict.product_verdict).toBe("fail");
  });

  it("keeps agreement runs decisive", () => {
    const verdict = deriveRunVerdict({
      oracle: "goal_judge",
      hardOk: true,
      judge: judge(true, "agree"),
      timedOut: false,
      finalText: "已完成",
    });
    expect(verdict.product_verdict).toBe("pass");
  });
});

describe("harvesting calibration candidates", () => {
  it("turns saved judge payloads into pending cases", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "judge-harvest-"));
    const runDir = path.join(root, "runs", "demo", "r1");
    await mkdir(runDir, { recursive: true });
    await writeFile(
      path.join(runDir, "judge_input.json"),
      JSON.stringify(JSON.parse(renderPayload(sampleInput, { boundary: false }))),
      "utf8",
    );
    const cases = await harvestCandidates(root);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.label).toBe("pending");
    expect(cases[0]!.id.startsWith("run-")).toBe(true);
    expect(cases[0]!.source_run).toContain("r1");
    expect(cases[0]!.input.elements).toHaveLength(1);
  });

  it("skips payloads it cannot convert", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "judge-harvest-bad-"));
    await writeFile(path.join(root, "judge_input.json"), "{\"nothing\": true}", "utf8");
    expect(await harvestCandidates(root)).toHaveLength(0);
  });
});

describe("calibration markdown", () => {
  it("prints kappa, the matrix and every case", () => {
    const report = scoreCalibration({
      prompt_version: "judge-3",
      model_id: "m",
      same_family: true,
      consistency: "double",
      min_kappa: 0.75,
      cases: caseResults(3, 0, 2, 0),
    });
    const md = calibrationMarkdown(report);
    expect(md).toContain("κ (Cohen)");
    expect(md).toContain("| 人标达成 | 3 | 0 |");
    expect(md).toContain("jc".length ? "tp0" : "");
    expect(md).toContain("样本不足");
    expect(md).toContain("自我复核");
  });
});
