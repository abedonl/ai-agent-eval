import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { COMMAND_GROUPS, printUnknownCommand, usageText } from "../src/cli/usage.ts";

/**
 * The usage screen is only useful if it is true. A helpful list of commands that no longer
 * exist is worse than no list: the user types one, gets "unknown command", and loses trust in
 * everything else on the screen. So the last test here reads `cli.ts` and compares.
 */

describe("usage screen", () => {
  it("starts with the three things a new user needs, in order", () => {
    const text = usageText();
    const first = COMMAND_GROUPS[0]!;
    expect(first.title).toBe("先做这个");
    expect(first.items.map((item) => item.usage.split(" ")[0])).toEqual(["doctor", "admin", "run"]);
    expect(text.indexOf("doctor")).toBeLessThan(text.indexOf("admin"));
  });

  it("tells the reader how to verify the gateway before anything else", () => {
    // The old first run hung on the gateway; the very top of the screen must prevent that.
    expect(usageText().split("\n").slice(0, 8).join("\n")).toContain("doctor");
  });

  it("documents the escape hatches that exist", () => {
    const text = usageText();
    expect(text).toContain("--skip-preflight");
    expect(text).toContain("--repeat 1");
    expect(text).toContain("--model-profile");
  });

  it("tells script users how to get parseable JSON and what exit codes mean", () => {
    const text = usageText();
    expect(text).toContain("--silent");
    expect(text).toContain("npx tsx src/cli.ts");
    expect(text).toContain("退出码：0");
    expect(text).toContain("2 用法错误");
    expect(text).toContain("3 环境未就绪");
  });

  it("has a summary for every line, and no empty groups", () => {
    for (const group of COMMAND_GROUPS) {
      expect(group.title.length).toBeGreaterThan(0);
      expect(group.items.length).toBeGreaterThan(0);
      for (const item of group.items) {
        expect(item.usage.trim().length).toBeGreaterThan(0);
        expect(item.summary.trim().length).toBeGreaterThan(0);
        // A summary that repeats the usage line teaches nothing.
        expect(item.summary).not.toBe(item.usage);
      }
    }
  });

  it("prints a mistyped command to stderr with the list attached", () => {
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    });
    printUnknownCommand("runn");
    const written = chunks.join("");
    expect(written).toContain("未知命令：runn");
    expect(written).toContain("doctor");
    vi.restoreAllMocks();
  });

  it("only lists commands that cli.ts actually implements", async () => {
    // Guards against the usage screen drifting away from the dispatcher.
    const source = await readFile(path.join(process.cwd(), "src", "cli.ts"), "utf8");
    const implemented = new Set(
      Array.from(source.matchAll(/if \(command === "([a-z0-9-]+)"/g)).map((match) => match[1]!),
    );
    expect(implemented.size).toBeGreaterThan(30);
    const listed = COMMAND_GROUPS.flatMap((group) => group.items.map((item) => item.usage.split(/\s+/)[0]!));
    const missing = listed.filter((name) => !implemented.has(name));
    expect(missing).toEqual([]);
  });
});
