import { describe, expect, it } from "vitest";
import { signature } from "../src/tree/tree.ts";

describe("tree node signature", () => {
  it("keeps wait duration distinct so 5s and 8s waits are separate nodes", () => {
    expect(signature("web_wait", { ms: 5000 })).not.toBe(signature("web_wait", { ms: 8000 }));
    expect(signature("web_wait", { ms: 5000 })).toBe(signature("web_wait", { ms: 5000 }));
  });

  it("treats computer_wait seconds and web_wait ms by their stated value", () => {
    expect(signature("computer_wait", { seconds: 2 })).toBe("computer_wait|ms:2");
    expect(signature("web_wait", { ms: 2000 })).toBe("web_wait|ms:2000");
  });

  it("distinguishes typed length but not the literal text, so runs with different secrets still share a node", () => {
    expect(signature("web_type", { target: "txt_phone", text: "13800000000" }))
      .toBe(signature("web_type", { target: "txt_phone", text: "13900000000" }));
    expect(signature("web_type", { target: "txt_phone", text: "138" }))
      .not.toBe(signature("web_type", { target: "txt_phone", text: "13800000000" }));
  });

  it("keeps replace mode separate from append mode", () => {
    expect(signature("web_type", { target: "txt_phone", text: "138", replace: true }))
      .not.toBe(signature("web_type", { target: "txt_phone", text: "138" }));
  });
});
