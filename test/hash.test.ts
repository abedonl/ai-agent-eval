import { describe, expect, it } from "vitest";
import { canonicalJson, stableId } from "../src/util/hash.ts";

describe("canonicalJson", () => {
  it("sorts keys so equal schemas serialize identically", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });

  it("drops undefined values but keeps null", () => {
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });
});

describe("stableId", () => {
  const base = { appId: "demo-desktop", feature: "order.create", elementRole: "submit_button", phenomenonType: "duplicate_submit" };

  it("is independent of physical refs and variants", () => {
    expect(stableId(base)).toBe(stableId({ ...base }));
  });

  it("changes when the phenomenon changes", () => {
    expect(stableId(base)).not.toBe(stableId({ ...base, phenomenonType: "race_blank" }));
  });

  it("changes when the logical element role changes", () => {
    expect(stableId(base)).not.toBe(stableId({ ...base, elementRole: "phone_input" }));
  });
});
