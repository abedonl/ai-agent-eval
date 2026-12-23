import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rejudgeRun, type RejudgeDeps } from "../src/run/rejudge.ts";

/**
 * Rejudge exists because a judge-gateway outage used to force a full scenario replay. These
 * tests pin the two halves that make it safe: the saved end state is enough to get a verdict,
 * and writing it back recomputes the same derived fields the original run would have had.
 */

const cleanups: string[] = [];

afterEach(async () => {
  for (const dir of cleanups.splice(0)) await rm(dir, { recursive: true, force: true });
});

function depsFor(answer: Record<string, unknown>): RejudgeDeps {
  return {
    scenario: { goal_judge: { consistency: "single" } } as unknown as RejudgeDeps["scenario"],
    runtime: {
      complete: async () => ({
        role: "assistant",
        content: [{ type: "text", text: JSON.stringify(answer) }],
        stopReason: "stop",
      }),
      getModel: () => undefined,
    } as unknown as RejudgeDeps["runtime"],
    agentModel: { id: "fake-agent", provider: "fake" } as unknown as RejudgeDeps["agentModel"],
    judgeModel: { id: "fake-judge", provider: "fake" } as unknown as RejudgeDeps["judgeModel"],
  };
}

async function writeRun(run: Record<string, unknown>, extras: {
  judgeInput?: Record<string, unknown>;
  verdictInput?: Record<string, unknown>;
} = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "rejudge-"));
  cleanups.push(dir);
  await writeFile(path.join(dir, "run.json"), JSON.stringify(run, null, 2));
  await writeFile(
    path.join(dir, "judge_input.raw.json"),
    JSON.stringify(extras.judgeInput ?? { goal: "提交订单", app: { id: "demo", feature: "order" }, agentFinalText: "已提交" }),
  );
  await writeFile(
    path.join(dir, "verdict_input.json"),
    JSON.stringify(extras.verdictInput ?? {
      oracle: "goal_judge",
      hardOk: true,
      timedOut: false,
      finalText: "已提交",
      gate_evidence_observed: [],
    }),
  );
  return dir;
}

describe("rejudge", () => {
  it("turns a judge outage into a settled verdict and writes it back", async () => {
    const dir = await writeRun({
      scenario: { id: "demo" },
      oracle: "goal_judge",
      outcome: "error",
      product_verdict: "unknown",
      harness_status: "error",
      harness_reason: "goal_judge failed: gateway 502",
      judge: { achieved: false, error: "gateway 502" },
      agent_final_text: "已提交",
      expect: [],
    });

    const result = await rejudgeRun({ runPath: dir, write: true, deps: depsFor({ achieved: true, reasons: ["订单列表出现新记录"], evidence: ["订单 #42"] }) });

    expect(result.before.product_verdict).toBe("unknown");
    expect(result.after.product_verdict).toBe("pass");
    expect(result.after.outcome).toBe("achieved");
    expect(result.judge.achieved).toBe(true);
    expect(result.written).toBe(true);

    const saved = JSON.parse(await readFile(path.join(dir, "run.json"), "utf8")) as Record<string, unknown>;
    expect(saved.product_verdict).toBe("pass");
    expect(saved.outcome).toBe("achieved");
    expect((saved.judge as { achieved?: boolean }).achieved).toBe(true);
    expect((saved.rejudge as { previous?: { product_verdict?: string } }).previous?.product_verdict).toBe("unknown");
  });

  it("keeps the run untouched without --write", async () => {
    const dir = await writeRun({
      scenario: { id: "demo" },
      oracle: "goal_judge",
      outcome: "error",
      product_verdict: "unknown",
      harness_status: "error",
      judge: { achieved: false, error: "gateway 502" },
      agent_final_text: "已提交",
      expect: [],
    });

    const result = await rejudgeRun({ runPath: dir, deps: depsFor({ achieved: false, reasons: ["没有订单"], evidence: [] }) });

    expect(result.written).toBe(false);
    const saved = JSON.parse(await readFile(path.join(dir, "run.json"), "utf8")) as Record<string, unknown>;
    expect(saved.product_verdict).toBe("unknown");
    expect(saved.rejudge).toBeUndefined();
  });

  it("refuses a hard-oracle run and a run without the structured payload", async () => {
    const hard = await writeRun({ scenario: { id: "demo" }, oracle: "hard", outcome: "achieved" });
    await expect(rejudgeRun({ runPath: hard, deps: depsFor({ achieved: true }) })).rejects.toThrow(/oracle=hard/);

    const dir = await mkdtemp(path.join(tmpdir(), "rejudge-old-"));
    cleanups.push(dir);
    await writeFile(path.join(dir, "run.json"), JSON.stringify({ scenario: { id: "demo" }, oracle: "goal_judge" }));
    await expect(rejudgeRun({ runPath: dir, deps: depsFor({ achieved: true }) })).rejects.toThrow(/judge_input\.raw\.json/);
  });

  it("recomputes a hard-assert failure even when the new judge says achieved", async () => {
    const dir = await writeRun(
      {
        scenario: { id: "demo" },
        oracle: "both",
        outcome: "not_achieved",
        product_verdict: "fail",
        harness_status: "completed",
        judge: { achieved: false, error: "gateway 502" },
        agent_final_text: "已提交",
        expect: [{ ok: false }],
      },
      { verdictInput: { oracle: "both", hardOk: false, timedOut: false, finalText: "已提交", gate_evidence_observed: [] } },
    );

    const result = await rejudgeRun({ runPath: path.join(dir, "run.json"), deps: depsFor({ achieved: true, reasons: ["看起来完成"], evidence: [] }) });
    expect(result.after.product_verdict).toBe("fail");
  });
});
