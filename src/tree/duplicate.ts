/**
 * A duplicate-submit node is a real product defect only when the extra
 * attempts actually produced extra orders AND the run was judged unsuccessful.
 *
 * Counter-examples that must NOT become a red node / finding (see plan §6.6):
 *  - rejected-input retries: attempts > 1 but orders_total <= 1 (bad phone,
 *    empty input) — the backend refused them, nothing was duplicated;
 *  - intentional multi-order scenarios (F4): orders_total > 1 but every hard
 *    expect passes and the outcome is achieved.
 */
export interface DuplicateSubmitInput {
  attempts_seen?: number | null;
  orders_total?: number | null;
  expect_ok?: boolean[];
  outcome?: string;
}

export function isDuplicateSubmitDefect(input: DuplicateSubmitInput): boolean {
  const attempts = input.attempts_seen ?? 0;
  const orders = input.orders_total ?? 0;
  if (attempts <= 1 || orders <= 1) return false;
  const anyExpectFailed = (input.expect_ok ?? []).some((ok) => !ok);
  const judgedFailed = input.outcome === "false_success";
  return anyExpectFailed || judgedFailed;
}
