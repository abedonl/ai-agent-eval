import { readRunFiles } from "../admin/model/run.ts";

/**
 * Child entry point for one analysis shard. Reads run.json paths from stdin as a JSON array and
 * writes the parsed RunSummary[] to stdout. No aggregation happens here: the controller merges
 * shards and runs the shared `buildOverview`, so a worker and an in-process call agree on every
 * number by construction.
 */
let input = "";
for await (const chunk of process.stdin) input += chunk;

let files: string[] = [];
try {
  const parsed = JSON.parse(input);
  if (Array.isArray(parsed)) files = parsed.filter((item): item is string => typeof item === "string");
} catch {
  process.stderr.write("analyze-child: stdin must be a JSON array of run.json paths\n");
  process.exit(2);
}

const runs = await readRunFiles(files);
process.stdout.write(JSON.stringify(runs));
