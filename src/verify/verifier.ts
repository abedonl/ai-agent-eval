import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadScenario } from "../config/load.ts";
import { runExplore } from "../run/explore.ts";
import type { PacingName } from "../motor/profile.ts";
import { loadFindings, saveFindings, statusAfterVerdict, type Finding } from "../findings/findings.ts";
import { verificationVerdict } from "./verdict.ts";

export interface VerificationResult {
  finding_id: string;
  scenario_id: string;
  persona_id: string;
  pacing: PacingName;
  criterion: string;
  verdict: "confirmed" | "refuted" | "inconclusive";
  trials: Array<{
    run_id: string;
    drops: number;
    outcome: string;
    product_verdict: "pass" | "fail" | "unknown";
    harness_status: "completed" | "abandoned" | "error";
    duration_ms: number;
    error?: string;
  }>;
  verified_at: string;
}

export interface VerifyOptions {
  findingsFile: string;
  findingId: string;
  /** Trials to run; stop early once the criterion is met. */
  n?: number;
  /** Override the arm recorded in the finding. */
  pacing?: PacingName;
  /** Explicit run_seed override (CLI --seed) for all verification trials. */
  seed?: number;
}

/**
 * Verification is an independent rerun of the same scenario/persona/arm, judged against a
 * pre-registered criterion. It never invents a "fixed" verdict, but it does advance the
 * workflow status: a fix that still reproduces becomes `regressed`, one that no longer
 * reproduces stops being `open` (see `statusAfterVerdict`).
 */
export async function verifyFinding(options: VerifyOptions): Promise<VerificationResult> {
  const findings = await loadFindings(options.findingsFile);
  const target = findings.find((finding) => finding.finding_id === options.findingId);
  if (!target) throw new Error(`Finding ${options.findingId} not found in ${options.findingsFile}`);

  const scenario = await loadScenario(target.scenario_id);
  const pacing: PacingName = options.pacing ?? (target.seen_arms.includes("fast") ? "fast" : "human");
  const n = options.n ?? 3;
  const needed = Math.ceil(n * 2 / 3);
  const criterion =
    target.kind === "signal" && target.evidence.drops > 0
      ? `${pacing} 臂 ≥${needed}/${n} 次重跑 input_drops > 0`
      : `${pacing} 臂 ≥${needed}/${n} 次重跑复现失败`;

  const trials: VerificationResult["trials"] = [];
  /** Persona actually used by the trials; the finding itself does not carry one. */
  let personaId = "";
  // A trial "reproduces" the defect only when the harness actually finished AND the product
  // verdict came back negative. A harness-blocked trial (browser never up, URL detour, budget
  // bail) produces outcome "error"/"abandoned" with product_verdict "unknown" — that is NOT
  // evidence the defect is real, so it must not count as a hit or it would "confirm" findings
  // the tool itself is failing to observe.
  const isHit = (trial: (typeof trials)[number]): boolean =>
    target.evidence.drops > 0
      ? trial.drops > 0
      : trial.harness_status === "completed" && trial.product_verdict === "fail";
  for (let index = 0; index < n; index += 1) {
    const result = await runExplore({ appId: scenario.app, scenarioId: scenario.id, pacing, seed: options.seed });
    const drops = result.input_drops ?? 0;
    personaId ||= result.persona_id;
    trials.push({
      run_id: result.run_id,
      drops,
      outcome: result.outcome,
      product_verdict: result.product_verdict,
      harness_status: result.harness_status,
      duration_ms: result.duration_ms,
      error: result.error,
    });
    const hits = trials.filter(isHit).length;
    // Early stop once the verdict is mathematically settled. Blocked trials are not negatives,
    // so they must not shorten the batch: only a real clean run counts against the criterion.
    const negatives = trials.filter((trial) => trial.harness_status === "completed" && !isHit(trial)).length;
    if (hits >= needed || negatives > n - needed) break;
  }

  const hits = trials.filter(isHit).length;
  // Blocked trials are not negatives: with zero completed trials the honest label is
  // "inconclusive", not "refuted" (which would mark the finding as gone).
  const verdict = verificationVerdict({
    hits,
    needed,
    negatives: trials.filter((trial) => trial.harness_status === "completed" && !isHit(trial)).length,
    total: n,
  });
  const verification: VerificationResult = {
    finding_id: target.finding_id,
    scenario_id: target.scenario_id,
    persona_id: personaId,
    pacing,
    criterion,
    verdict,
    trials,
    verified_at: new Date().toISOString(),
  };

  const updated: Finding[] = findings.map((finding) =>
    finding.finding_id === target.finding_id
      ? { ...finding, status: statusAfterVerdict(finding.status, verdict), verification }
      : finding,
  );
  await saveFindings(options.findingsFile, target.scenario_id, updated);
  const outFile = path.join(path.dirname(options.findingsFile), `verification-${target.finding_id}.json`);
  await mkdir(path.dirname(outFile), { recursive: true });
  await writeFile(outFile, JSON.stringify(verification, null, 2));

  return verification;
}
