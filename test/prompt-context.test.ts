import { describe, expect, it } from "vitest";
import { sanitizeComputerType } from "../src/runtime/input-sanitizer.ts";
import { renderDesktopWindowContext } from "../src/run/explore.ts";

describe("desktop prompt context", () => {
  it("hands the agent the exact window address it already read", () => {
    const block = renderDesktopWindowContext("computer:local/w1pw", "Window Demo Order");
    expect(block).toContain("computer:local/w1pw");
    expect(block).toContain("Window Demo Order");
    expect(block).toContain("不要拼 `computer:window/...`");
  });

  it("replaces known form fields and strips non-digits from phone input", () => {
    const input: Record<string, unknown> = {
      target: "getByTestId('txt_phone')",
      text: "19323299636abc",
    };
    expect(sanitizeComputerType(input)).toBe(true);
    expect(input.text).toBe("19323299636");
    expect(input.replace).toBe(true);
  });

  it("leaves an unrelated field alone", () => {
    const input: Record<string, unknown> = { target: "getByRole('textbox').first()", text: "hello" };
    expect(sanitizeComputerType(input)).toBe(false);
    expect(input.replace).toBeUndefined();
  });
});
