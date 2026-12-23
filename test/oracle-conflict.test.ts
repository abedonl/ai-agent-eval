import { describe, expect, it } from "vitest";
import { detectOracleConflict } from "../src/run/explore.ts";

describe("detectOracleConflict (plan §4.3)", () => {
  const both = { oracle: "both" as const, expectCount: 2 };

  it("flags disagreement when hard passes and judge fails", () => {
    expect(detectOracleConflict({ ...both, hardOk: true, judgeOk: false })).toBe(true);
  });

  it("flags disagreement when hard fails and judge passes", () => {
    expect(detectOracleConflict({ ...both, hardOk: false, judgeOk: true })).toBe(true);
  });

  it("does not flag agreement", () => {
    expect(detectOracleConflict({ ...both, hardOk: true, judgeOk: true })).toBe(false);
    expect(detectOracleConflict({ ...both, hardOk: false, judgeOk: false })).toBe(false);
  });

  it("does not flag when either oracle did not run", () => {
    expect(detectOracleConflict({ oracle: "hard", expectCount: 2, hardOk: true, judgeOk: false })).toBe(false);
    expect(detectOracleConflict({ ...both, expectCount: 0, hardOk: true, judgeOk: false })).toBe(false);
  });

  it("treats a judge outage as a harness error, not a conflict", () => {
    expect(
      detectOracleConflict({ ...both, hardOk: true, judgeOk: false, judgeError: "judge timeout" }),
    ).toBe(false);
  });
});
