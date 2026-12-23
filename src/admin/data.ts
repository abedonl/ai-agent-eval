/**
 * Admin read-model facade.
 *
 * The console only reads what the harness already wrote, so the modules behind this file are
 * layered instead of mixed:
 *
 *   paths.ts            filesystem anchors (`eval/`) + numeric/redaction helpers
 *   model/*.ts          one file shape -> one record: run, scenario, experiment, discovery, tree
 *   aggregate/*.ts      many records -> page numbers: overview, feedback pool, stability
 *
 * Everything the server, CLI, report and target catalog used to import from here is re-exported
 * below, so the split is internal. New code should import from the module that owns the concept
 * (`model/run.ts` for a run, `aggregate/overview.ts` for totals) rather than from this facade.
 */

export { EVAL_DIR } from "./paths.ts";

export * from "./model/run.ts";
export * from "./model/scenario.ts";
export * from "./model/experiment.ts";
export * from "./model/discovery.ts";
export * from "./model/tree.ts";

export * from "./aggregate/overview.ts";
export * from "./aggregate/feedback.ts";
export * from "./aggregate/stability.ts";
export * from "./aggregate/models.ts";
export * from "./aggregate/judge.ts";
