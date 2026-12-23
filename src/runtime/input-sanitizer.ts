import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PHONE_FIELD = /(txt_phone|phone\s*input|手机号|电话)/i;
const KNOWN_TEXT_FIELD = /(txt_phone|phone\s*input|txt_order_no|order\s*number|订单号|txt_body|备注|body)/i;

/** The tool accepts a string selector or an object target; flatten both to one searchable label. */
export function describeTypeTarget(target: unknown): string {
  if (typeof target === "string") return target;
  if (!target || typeof target !== "object") return "";
  const value = target as Record<string, unknown>;
  return [
    value.ref,
    value.automation_id,
    value.automationId,
    value.name,
    value.role,
  ].filter((part): part is string => typeof part === "string").join(" ");
}

/**
 * Native keystrokes append to a focused field. A repeated phone/order field then becomes a
 * concatenation of old and new values, and an active IME can insert non-digits. For known form
 * fields, replace the value and strip non-digits from phone input before the tool executes.
 */
export function sanitizeComputerType(input: Record<string, unknown>): boolean {
  const label = describeTypeTarget(input.target);
  if (!label) return false;
  if (PHONE_FIELD.test(label)) {
    const text = input.text === undefined ? "" : String(input.text);
    input.text = text.replace(/\D/g, "");
    input.replace = true;
    return true;
  }
  if (KNOWN_TEXT_FIELD.test(label)) {
    input.replace = true;
    return true;
  }
  return false;
}

export default function inputSanitizer(pi: ExtensionAPI): void {
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "computer_type") return;
    sanitizeComputerType(event.input as Record<string, unknown>);
  });
}
