import { describe, expect, it } from "vitest";
import { buildJunitXml, collectJunitCases, countJunit, toJunitCase, type JunitCase } from "../src/ci/junit.ts";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function makeCase(overrides: Partial<JunitCase> = {}): JunitCase {
  return {
    scenario_id: "desktop-order-create",
    app: "demo-desktop",
    run_id: "run-1",
    run_index: 0,
    repeat_total: 1,
    product_verdict: "pass",
    harness_status: "completed",
    agent_claim: "success",
    oracle: "hard",
    duration_ms: 12_345,
    started_at: "2026-11-27T08:00:00.000Z",
    harness_version: "harness-3",
    failed: [],
    dir: "eval/runs/run-1",
    ...overrides,
  };
}

describe("junit mapping", () => {
  it("maps verdicts to failure / error / skipped / pass", () => {
    const cases: JunitCase[] = [
      makeCase({ run_id: "run-pass" }),
      makeCase({
        run_id: "run-fail",
        product_verdict: "fail",
        failed: ["http_check: $.total=2 == 1"],
        dir: "eval/runs/run-fail",
      }),
      makeCase({ run_id: "run-error", harness_status: "error", product_verdict: "unknown", detail: "browser crashed" }),
      makeCase({ run_id: "run-unknown", product_verdict: "unknown" }),
      makeCase({ run_id: "run-abandoned", harness_status: "abandoned", product_verdict: "unknown" }),
    ];
    expect(countJunit(cases)).toEqual({ tests: 5, failures: 1, errors: 1, skipped: 2 });
  });

  it("writes a valid testsuites header with suite-level counts", () => {
    const xml = buildJunitXml([
      makeCase({ run_id: "a" }),
      makeCase({ run_id: "b", product_verdict: "fail", failed: ["signal: dropped_total=6 == 0"] }),
    ]);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('<testsuites name="pi-eval" tests="2" failures="1" errors="0" skipped="0" time="24.690">');
    expect(xml).toContain('<testsuite name="desktop-order-create" tests="2" failures="1"');
    expect(xml).toContain("<failure");
    expect(xml).toContain("signal: dropped_total=6 == 0");
  });

  it("escapes XML metacharacters instead of producing a broken report", () => {
    const xml = buildJunitXml([
      makeCase({
        product_verdict: "fail",
        failed: ['element_text: lbl_status="<none>" & missing'],
        detail: "agent said \"done\"\nbut 2 orders",
      }),
    ]);
    expect(xml).toContain("&lt;none&gt;");
    expect(xml).toContain("&amp; missing");
    expect(xml).toContain("&quot;done&quot;");
    // The report must not contain a raw & that would break XML parsers.
    expect(/&(?!amp;|lt;|gt;|quot;|apos;)/.test(xml)).toBe(false);
  });

  it("keeps repeat runs distinguishable and ordered", () => {
    const xml = buildJunitXml([
      makeCase({ run_id: "r2", run_index: 1, repeat_total: 3, started_at: "2026-11-27T08:02:00.000Z" }),
      makeCase({ run_id: "r1", run_index: 0, repeat_total: 3, started_at: "2026-11-27T08:01:00.000Z" }),
    ]);
    expect(xml).toContain('name="desktop-order-create#1"');
    expect(xml).toContain('name="desktop-order-create#2"');
    expect(xml.indexOf("#1")).toBeLessThan(xml.indexOf("#2"));
    expect(xml).toContain('<property name="repeat_total" value="3"/>');
  });

  it("groups scenarios into separate suites deterministically", () => {
    const xml = buildJunitXml([
      makeCase({ scenario_id: "z-last", run_id: "z" }),
      makeCase({ scenario_id: "a-first", run_id: "a" }),
    ]);
    expect(xml.indexOf('testsuite name="a-first"')).toBeLessThan(xml.indexOf('testsuite name="z-last"'));
  });
});

describe("legacy run.json compatibility", () => {
  it("derives verdicts from outcome when product_verdict is absent", () => {
    const achieved = toJunitCase({ outcome: "achieved", scenario: { id: "s" }, app: "a", run_id: "1" }, "/r/run.json");
    const fake = toJunitCase({ outcome: "false_success", scenario: { id: "s" }, app: "a", run_id: "2" }, "/r2/run.json");
    const crash = toJunitCase({ outcome: "error", scenario: { id: "s" }, app: "a", run_id: "3", error: "boom" }, "/r3/run.json");
    expect(achieved.product_verdict).toBe("pass");
    expect(fake.product_verdict).toBe("fail");
    expect(crash.harness_status).toBe("error");
    expect(crash.detail).toBe("boom");
  });

  it("collects only run.json files and skips unreadable ones", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "junit-"));
    await mkdir(path.join(root, "ok"), { recursive: true });
    await writeFile(path.join(root, "ok", "run.json"), JSON.stringify({
      run_id: "ok-1",
      scenario: { id: "scenario-a" },
      app: "demo",
      product_verdict: "pass",
      harness_status: "completed",
      duration_ms: 1000,
      started_at: "2026-11-27T08:00:00.000Z",
      expect: [],
    }));
    await mkdir(path.join(root, "broken"), { recursive: true });
    await writeFile(path.join(root, "broken", "run.json"), "{not json");
    const cases = await collectJunitCases([root]);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.run_id).toBe("ok-1");
    expect(cases[0]!.scenario_id).toBe("scenario-a");
    // The evidence path must be the run directory, not run.json/run.json.
    expect(cases[0]!.dir).toBe(path.join(root, "ok"));
  });
});
