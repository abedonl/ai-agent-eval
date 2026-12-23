import { describe, expect, it } from "vitest";
import { detectLoginGateText } from "../src/discover/auth.ts";
import { detectBlockedPage } from "../src/web/block-page.ts";

describe("detectLoginGateText", () => {
  it("recognizes QR login copy from a popup login dialog", () => {
    expect(detectLoginGateText("扫描二维码登录 请使用 豆瓣客户端 扫码登录")).toBe("qr");
    expect(detectLoginGateText("登录后你可以：免费看高清视频 扫码登录")).toBe("qr");
  });

  it("recognizes password / SMS tabs in a login dialog", () => {
    expect(detectLoginGateText("密码登录 短信登录 注册账号")).toBe("password");
    expect(detectLoginGateText("账户登录 扫码登录")).toBe("qr");
  });

  it("does not confuse an app-download QR with a login gate", () => {
    // Douban's landing page says 扫码直接下载 for its app; that is not a login wall.
    expect(detectLoginGateText("豆瓣 7.0 下载豆瓣 App 扫码直接下载 iOS / Android")).toBeNull();
    expect(detectLoginGateText("首页 动态 热门 登录")).toBeNull();
  });
});

describe("detectBlockedPage", () => {
  it("recognizes a WAF / risk-control page", () => {
    const evidence = detectBlockedPage({
      title: "418",
      text: "请求已被站点的安全策略拦截。本站点已启用安全防护服务以抵御在线攻击，本次访问已被限制。请求 ID: 6807685842506890742",
    });
    expect(evidence).toBeTruthy();
    expect(evidence).toContain("安全策略拦截");
  });

  it("recognizes the 'too busy' interstitial mature sites show under bursts", () => {
    expect(detectBlockedPage({ text: "全部频道 内容太火爆了，请稍后再试" })).toContain("请稍后再试");
    expect(detectBlockedPage({ text: "当前页面异常 请刷新或切换账户试试" })).toContain("当前页面异常");
  });

  it("does not flag an ordinary page", () => {
    expect(detectBlockedPage({ title: "豆瓣", text: "豆瓣读书 豆瓣电影 豆瓣音乐 热门话题 精选内容" })).toBeNull();
    expect(detectBlockedPage(undefined)).toBeNull();
  });
});
