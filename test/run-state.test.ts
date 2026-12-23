import { describe, expect, it } from "vitest";
import { isProductFailure, runStateOf } from "../src/run/state.ts";

describe("runStateOf", () => {
  it("reads legacy runs from `outcome`, never inventing a harness problem", () => {
    expect(runStateOf({ outcome: "achieved" })).toBe("achieved");
    expect(runStateOf({ outcome: "false_success" })).toBe("false_success");
    expect(runStateOf({ outcome: "error" })).toBe("error");
    // Old runs have no harness field: "abandoned" only says the goal was not reached.
    expect(runStateOf({ outcome: "abandoned" })).toBe("not_achieved");
    expect(runStateOf({ outcome: "not_achieved" })).toBe("not_achieved");
    // A legacy budget abort is a harness stop, not the agent giving up.
    expect(runStateOf({ outcome: "abandoned", budget_exceeded: "max_steps" })).toBe("blocked");
    expect(runStateOf({})).toBe("unknown");
  });

  it("separates an admitted miss from a false success on completed runs", () => {
    const completed = { product_verdict: "fail", harness_status: "completed", outcome: "abandoned" };
    expect(runStateOf({ ...completed, agent_claim: "failure" })).toBe("not_achieved");
    expect(runStateOf({ ...completed, agent_claim: "none" })).toBe("not_achieved");
    expect(runStateOf({ ...completed, outcome: "false_success", agent_claim: "success" })).toBe("false_success");
  });

  it("keeps harness failures out of the product verdict", () => {
    expect(runStateOf({ product_verdict: "unknown", harness_status: "abandoned", outcome: "abandoned" })).toBe("blocked");
    expect(runStateOf({ product_verdict: "unknown", harness_status: "error", outcome: "error" })).toBe("error");
    // A completed harness whose oracle could not decide is unknown, not a failure.
    expect(runStateOf({ product_verdict: "unknown", harness_status: "completed", outcome: "abandoned" })).toBe("unknown");
    expect(runStateOf({ product_verdict: "pass", harness_status: "completed", outcome: "achieved" })).toBe("achieved");
    // Older files recorded the harness status but no verdict; a run that never finished is
    // still blocked rather than a product miss.
    expect(runStateOf({ outcome: "abandoned", harness_status: "abandoned" })).toBe("blocked");
    expect(runStateOf({ outcome: "error", harness_status: "error" })).toBe("error");
  });

  it("counts only judged product failures as failures", () => {
    expect(isProductFailure("false_success")).toBe(true);
    expect(isProductFailure("not_achieved")).toBe(true);
    expect(isProductFailure("blocked")).toBe(false);
    expect(isProductFailure("unknown")).toBe(false);
    expect(isProductFailure("error")).toBe(false);
    expect(isProductFailure("achieved")).toBe(false);
  });
});
