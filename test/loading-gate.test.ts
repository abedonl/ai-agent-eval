import { describe, expect, it } from "vitest";
import { detectStuckLoading } from "../src/web/loading-gate.ts";

describe("detectStuckLoading", () => {
  it("flags a loading page whose scripts failed", () => {
    const signal = detectStuckLoading({
      text: "豆瓣读书 搜索： 正在搜索... © 2005－2026 douban.com",
      consoleErrors: ["pageerror: $ is not defined", "pageerror: DetectBrowser is not defined"],
    });
    expect(signal?.detected).toBe(true);
    expect(signal?.evidence).toContain("正在搜索");
    expect(signal?.evidence).toContain("$ is not defined");
  });

  it("flags a loading page whose API answered 412", () => {
    const signal = detectStuckLoading({
      text: "加载中",
      networkErrors: ["http 412: GET https://example.com/api/search?q=x"],
    });
    expect(signal?.detected).toBe(true);
    expect(signal?.evidence).toContain("412");
  });

  it("does not flag a loading phrase without any script or network failure", () => {
    expect(detectStuckLoading({ text: "正在搜索...", consoleErrors: [], networkErrors: [] })).toBeNull();
  });

  it("does not flag script failures on a page that is not stuck loading", () => {
    const signal = detectStuckLoading({
      text: "豆瓣 首页 电影 书籍 音乐",
      consoleErrors: ["pageerror: $ is not defined"],
    });
    expect(signal).toBeNull();
  });
});
