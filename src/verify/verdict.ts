/**
 * Verdict of a re-verification batch.
 *
 * A trial that never finished (harness error/abandoned, product verdict unknown) is neither
 * evidence for nor against the defect. Counting those as "did not reproduce" would let three
 * broken browser launches mark a real finding as `not_seen` ("fixed") — the exact opposite of
 * what the runner is supposed to prove. So only completed trials can refute, and only once the
 * negatives make the pre-registered hit count unreachable.
 */

export type VerificationVerdict = "confirmed" | "refuted" | "inconclusive";

export interface VerdictInput {
  /** Trials that reproduced the defect. */
  hits: number;
  /** Hits required by the pre-registered criterion. */
  needed: number;
  /** Completed trials that did NOT reproduce it; the only usable negative evidence. */
  negatives: number;
  /** Planned trial count (`--n`). */
  total: number;
}

export function verificationVerdict(input: VerdictInput): VerificationVerdict {
  if (input.hits >= input.needed) return "confirmed";
  // It reproduced, just not often enough: that is not a refutation.
  if (input.hits > 0) return "inconclusive";
  // With `needed` hits still possible, a clean run or two is not enough to call the defect gone.
  return input.negatives > input.total - input.needed ? "refuted" : "inconclusive";
}
