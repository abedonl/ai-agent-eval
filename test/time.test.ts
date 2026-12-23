import { describe, expect, it } from "vitest";
import { dayKey, shiftDayKey } from "../src/util/time.ts";

describe("local calendar keys", () => {
  it("formats a local timestamp without slipping into UTC's day", () => {
    // Built from local components, so this holds in any timezone: 00:30 local is today.
    const early = new Date(2026, 11, 4, 0, 30);
    expect(dayKey(early)).toBe("2026-12-04");
    expect(dayKey("")).toBe("");
    expect(dayKey("not a date")).toBe("");
  });

  it("shifts across month ends on the calendar, not by fixed 24h steps", () => {
    const firstOfDecember = new Date(2026, 11, 1, 0, 10);
    expect(shiftDayKey(-1, firstOfDecember)).toBe("2026-11-30");
    expect(shiftDayKey(31, firstOfDecember)).toBe("2027-01-01");
  });
});
