import { describe, expect, it } from "vitest";
import { concludeLoginWall, detectLoginWall, describeLoginWall } from "../src/web/login-wall.ts";

const page = (over: Partial<{ url: string; title: string; text: string; alerts: string[] }> = {}) => ({
  url: "https://t.bilibili.com/",
  title: "哔哩哔哩动态",
  text: "首页 动态 热门 登录",
  alerts: [] as string[],
  ...over,
});

describe("detectLoginWall", () => {
  it("recognizes the login dialog that blocks an unauthenticated action", () => {
    const evidence = detectLoginWall(page({ text: "请先登录 扫码登录 密码登录 手机号登录" }));
    expect(evidence).toBeTruthy();
    expect(evidence).toContain("请先登录");
  });

  it("matches B站's real dialog copy (扫描二维码登录 / 密码登录 / 短信登录)", () => {
    const evidence = detectLoginWall(page({
      text: "登录后你可以：免费看高清视频 扫描二维码登录 密码登录 短信登录",
    }));
    expect(evidence).toBeTruthy();
    expect(evidence).toContain("密码登录");
  });

  it("recognizes a captcha even when the copy is generic", () => {
    const evidence = detectLoginWall(page({ text: "安全验证 请完成验证 拖动滑块" }));
    expect(evidence).toBeTruthy();
    expect(evidence).toContain("验证码");
  });

  it("treats a passport URL as the gate", () => {
    expect(detectLoginWall(page({ url: "https://passport.bilibili.com/login" }))).toContain("URL 跳到");
  });

  it("does not flag a normal page whose nav merely has a 登录 button", () => {
    expect(detectLoginWall(page())).toBeNull();
  });

  it("ignores a page that only mentions 登录后 in unrelated copy without a gate", () => {
    expect(detectLoginWall(page({ text: "登录后可同步收藏（示例文案）", title: "设置" }))).toBeNull();
  });

  it("does not treat persistent header marketing copy as a gate", () => {
    // Bilibili prints this on every page; flagging it downgraded every failed run to 需要登录.
    expect(detectLoginWall(page({
      text: "登录后你可以：免费看高清视频 登录后即可同步收藏 登录后才能发弹幕",
      title: "哔哩哔哩 (゜-゜)つロ 干杯~-bilibili",
    }))).toBeNull();
  });

  it("still flags the real QR dialog even when the marketing copy is present", () => {
    const evidence = detectLoginWall(page({ text: "登录后你可以：免费看高清视频 扫描二维码登录 密码登录" }));
    expect(evidence).toBeTruthy();
    expect(evidence).toContain("密码登录");
  });

  it("returns null without a snapshot", () => {
    expect(detectLoginWall(undefined)).toBeNull();
  });
});

describe("concludeLoginWall", () => {
  it("detects a gate still present on the final page", () => {
    const signal = concludeLoginWall([], true);
    expect(signal.detected).toBe(true);
    expect(signal.evidence).toContain("最终页面");
  });

  it("detects a gate that blocked at least two observations", () => {
    const signal = concludeLoginWall(
      [
        { step: 4, evidence: "页面出现「请先登录」" },
        { step: 7, evidence: "页面出现「扫码登录」" },
      ],
      false,
    );
    expect(signal.detected).toBe(true);
    expect(signal.steps).toEqual([4, 7]);
  });

  it("does not override a verdict on a single transient hit that is gone at the end", () => {
    const signal = concludeLoginWall([{ step: 3, evidence: "页面出现「请先登录」" }], false);
    expect(signal.detected).toBe(false);
  });
});

describe("describeLoginWall", () => {
  it("renders an audit line with the steps", () => {
    expect(describeLoginWall({ detected: true, evidence: "页面出现「请先登录」", steps: [3, 5] }))
      .toBe("需要登录（第 3、5 步）：页面出现「请先登录」");
  });

  it("stays silent when nothing was detected", () => {
    expect(describeLoginWall({ detected: false, evidence: "x", steps: [] })).toBeNull();
  });
});
