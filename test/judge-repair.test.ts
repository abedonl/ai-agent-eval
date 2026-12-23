import { describe, expect, it } from "vitest";
import { repairJson } from "../src/oracle/judge.ts";

describe("judge answer repair", () => {
  it("recovers a verdict truncated right after a string value", () => {
    const repaired = repairJson('{"achieved": false, "reasons": ["目标动作未发生"');
    expect(repaired).toMatchObject({ achieved: false, reasons: ["目标动作未发生"] });
  });

  it("recovers a verdict truncated with an open array", () => {
    const repaired = repairJson('{"achieved": true, "reasons": ["目标动作已发生"');
    expect(repaired).toMatchObject({ achieved: true });
  });

  it("drops a dangling comma before the closing brace", () => {
    const repaired = repairJson('{"achieved": true, "reasons": [], "evidence": [],}');
    expect(repaired).toMatchObject({ achieved: true });
  });

  it("leaves a well-formed answer untouched", () => {
    const repaired = repairJson('{"achieved": true, "reasons": ["ok"], "evidence": ["x"]}');
    expect(repaired).toMatchObject({ achieved: true, reasons: ["ok"] });
  });

  it("gives up on a fragment that carries no verdict", () => {
    expect(repairJson("not json at all")).toBeUndefined();
  });
});
