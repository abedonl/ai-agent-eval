import { describe, expect, it } from "vitest";
import { verificationVerdict } from "../src/verify/verdict.ts";

describe("verificationVerdict", () => {
  it("confirms as soon as the criterion is met", () => {
    expect(verificationVerdict({ hits: 2, needed: 2, negatives: 1, total: 3 })).toBe("confirmed");
    expect(verificationVerdict({ hits: 3, needed: 2, negatives: 0, total: 3 })).toBe("confirmed");
  });

  it("does not refute on a single clean run when two hits were required", () => {
    // 1 negative out of 3 leaves 2 trials that could still have reproduced → not settled.
    expect(verificationVerdict({ hits: 0, needed: 2, negatives: 1, total: 3 })).toBe("inconclusive");
    expect(verificationVerdict({ hits: 0, needed: 2, negatives: 2, total: 3 })).toBe("refuted");
  });

  it("never refutes on blocked trials alone", () => {
    // Three browser launches that never finished: zero usable negatives.
    expect(verificationVerdict({ hits: 0, needed: 2, negatives: 0, total: 3 })).toBe("inconclusive");
  });

  it("keeps partial reproduction as inconclusive instead of refuted", () => {
    expect(verificationVerdict({ hits: 1, needed: 2, negatives: 2, total: 3 })).toBe("inconclusive");
  });
});
