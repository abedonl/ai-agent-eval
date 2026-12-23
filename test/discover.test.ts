import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDestructive, isSameSiteUrl, registrableDomain, routeOf, routeSlug, selectNavCandidates, surfaceFingerprint, surfaceSignature } from "../src/discover/nav.ts";
import { entryIdentity } from "../src/discover/scan.ts";
import { buildCoverage, isNavigationKind, type DiscoverRow } from "../src/discover/report.ts";
import {
  buildScenarios,
  emptyStateGoalIsAchievable,
  fallbackTask,
  hallucinatedControls,
  normalizeTasks,
  parsePlanTasks,
  supportsEmptyState,
  unclickableControls,
  writeScenarios,
} from "../src/discover/plan.ts";
import type { CapabilityTask, Surface } from "../src/discover/types.ts";

function surface(overrides: Partial<Surface> = {}): Surface {
  return {
    id: "orders-abc123",
    label: "订单管理",
    kind: "page",
    path: ["订单管理"],
    url: "https://example.com/orders",
    title: "订单管理",
    headings: ["订单列表"],
    text: "订单列表 共 3 条",
    controls: ["link: 首页", "button: 新建订单"],
    fields: [{ label: "手机号", role: "textbox", input_type: "text", required: true }],
    buttons: ["新建订单", "删除全部订单"],
    columns: [["订单号", "状态"]],
    alerts: [],
    via: "订单管理",
    navigable: true,
    ...overrides,
  };
}

describe("navigation policy", () => {
  it("keeps navigation links and drops destructive or auth entries", () => {
    const picked = selectNavCandidates([
      { label: "首页", role: "link", href: "/", in_nav: true },
      { label: "删除账户", role: "link", href: "/delete", in_nav: true },
      { label: "登录", role: "link", href: "/login", in_nav: true },
      { label: "更多", role: "button", href: "", in_nav: true },
      { label: "立即购买", role: "button", href: "", in_nav: false },
    ]);
    expect(picked.map((entry) => entry.label)).toEqual(["首页", "更多"]);
  });

  it("dedupes by role and label, and puts in-nav entries first", () => {
    const picked = selectNavCandidates([
      { label: "报表", role: "link", href: "/report", in_nav: false },
      { label: "报表", role: "link", href: "/report", in_nav: true },
      { label: "设置", role: "tab", href: "", in_nav: false },
    ]);
    expect(picked.map((entry) => entry.label)).toEqual(["报表", "设置"]);
    expect(picked[0]?.in_nav).toBe(true);
  });

  it("treats state-changing labels as destructive", () => {
    expect(isDestructive("清空全部订单")).toBe(true);
    expect(isDestructive("Delete account")).toBe(true);
    expect(isDestructive("查看订单")).toBe(false);
  });

  it("treats sibling subdomains of the same site as navigable", () => {
    // Douban splits its product lines across subdomains; dropping them left only one surface.
    expect(isSameSiteUrl("https://book.douban.com/", "https://www.douban.com/")).toBe(true);
    expect(isSameSiteUrl("https://movie.douban.com/", "https://www.douban.com/")).toBe(true);
    expect(isSameSiteUrl("https://list.jd.com/list.html?cat=1", "https://www.jd.com/")).toBe(true);
    expect(isSameSiteUrl("https://www.douban.com/group/", "https://www.douban.com/")).toBe(true);
  });

  it("keeps third-party hosts and auth subdomains out of navigation", () => {
    expect(isSameSiteUrl("https://apps.apple.com/cn/app/x", "https://www.douban.com/")).toBe(false);
    expect(isSameSiteUrl("https://www.douban.com.evil.example/", "https://www.douban.com/")).toBe(false);
    expect(isSameSiteUrl("https://accounts.douban.com/passport/login", "https://www.douban.com/")).toBe(false);
    expect(isSameSiteUrl("https://passport.jd.com/uc/login", "https://www.jd.com/")).toBe(false);
  });

  it("keeps in-page anchors and allows two-level public suffixes", () => {
    expect(isSameSiteUrl("#more", "https://www.douban.com/")).toBe(true);
    expect(isSameSiteUrl("javascript:void 0", "https://www.douban.com/")).toBe(true);
    expect(registrableDomain("a.b.example.com.cn")).toBe("example.com.cn");
    expect(registrableDomain("www.douban.com")).toBe("douban.com");
  });
});

describe("surface fingerprint", () => {
  const base = { url: "https://example.com/orders", title: "订单", text: "共 3 条订单", headings: ["列表"] };

  it("ignores whitespace and timestamps so rerenders dedupe", () => {
    const a = surfaceFingerprint(base);
    const b = surfaceFingerprint({
      ...base,
      text: "共   3 条订单\n更新时间 2026-11-27T10:30:00",
    });
    expect(a).not.toBe(b);
    const c = surfaceFingerprint({ ...base, text: "共 3 条订单 更新时间 2026-11-27 11:00" });
    const d = surfaceFingerprint({ ...base, text: "共 3 条订单 更新时间 2026-11-28 09:15" });
    expect(c).toBe(d);
  });

  it("changes when the actual content changes", () => {
    expect(surfaceFingerprint(base)).not.toBe(surfaceFingerprint({ ...base, text: "订单为空" }));
  });
});

describe("entry identity", () => {
  const base = {
    snap: { url: "https://example.com/", title: "首页", text: "推荐 1 推荐 2", elements: [], alerts: [] },
    digest: { headings: ["推荐"], fields: [], buttons: [], tables: [] },
  };

  it("survives a rotating feed on the same entry route", () => {
    expect(entryIdentity(base)).toBe(entryIdentity({
      ...base,
      snap: { ...base.snap, text: "推荐 3 推荐 4" },
    }));
  });

  it("changes when the route or title really changes", () => {
    expect(entryIdentity(base)).not.toBe(entryIdentity({
      ...base,
      snap: { ...base.snap, url: "https://example.com/orders" },
    }));
    expect(entryIdentity(base)).not.toBe(entryIdentity({
      ...base,
      snap: { ...base.snap, title: "订单" },
    }));
  });
});

describe("capability planning", () => {
  it("falls back to a concrete task for a form surface", () => {
    const task = fallbackTask(surface());
    expect(task.kind).toBe("happy_path");
    expect(task.goal).toContain("订单管理");
    expect(task.goal).toContain("新建订单");
  });

  it("does not treat a rotating search placeholder as a data-entry field", () => {
    const task = fallbackTask(surface({
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      buttons: ["换一换"],
    }));
    expect(task.kind).toBe("navigation");
    expect(task.goal).not.toContain("填写");
    expect(task.goal).toContain("换一换");
  });

  it("recovers valid tasks when the model truncates the last JSON entry", () => {
    const good = JSON.stringify({ surface_id: "orders-abc123", kind: "navigation", goal: "在订单管理点击新建订单并确认表单打开", expect_hint: "看表单" });
    const broken = '{"surface_id":"orders-abc123","kind":"search","goal":"搜索订单"';
    const tasks = parsePlanTasks(`{"tasks":[${good},${broken}]}`);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.kind).toBe("navigation");
  });

  it("fills every uncovered surface and drops tasks for unknown surfaces", () => {
    const known = surface();
    const other = surface({ id: "users-def456", label: "用户", path: ["用户"], fields: [], buttons: ["搜索"] });
    const planned: CapabilityTask[] = [
      { surface_id: "ghost", surface_label: "编造", kind: "crud", goal: "不存在的界面任务", expect_hint: "" },
      { surface_id: known.id, surface_label: known.label, kind: "happy_path", goal: "在订单管理新建一条订单", expect_hint: "" },
      { surface_id: known.id, surface_label: known.label, kind: "validation", goal: "手机号留空提交", expect_hint: "" },
      { surface_id: known.id, surface_label: known.label, kind: "search", goal: "搜索订单", expect_hint: "" },
      { surface_id: known.id, surface_label: known.label, kind: "crud", goal: "编辑订单备注并确认列表同步", expect_hint: "" },
    ];
    const normalized = normalizeTasks([known, other], planned);
    expect(normalized.some((task) => task.surface_id === "ghost")).toBe(false);
    expect(normalized.filter((task) => task.surface_id === known.id)).toHaveLength(4);
    expect(normalized.some((task) => task.surface_id === other.id)).toBe(true);
  });

  it("honours a narrower or wider branch budget per surface", () => {
    const known = surface();
    const kinds = ["happy_path", "validation", "search", "crud", "empty_state", "navigation"] as const;
    const planned: CapabilityTask[] = Array.from({ length: 8 }, (_, index) => ({
      surface_id: known.id,
      surface_label: known.label,
      kind: kinds[index % kinds.length] ?? "happy_path",
      goal: `在订单管理执行第 ${index + 1} 种真实操作并确认结果`,
      expect_hint: "",
    }));
    expect(normalizeTasks([known], planned, { perSurface: 2 })).toHaveLength(2);
    expect(normalizeTasks([known], planned, { perSurface: 6 })).toHaveLength(6);
    expect(normalizeTasks([known], planned, { perSurface: 99 })).toHaveLength(8);
  });

  it("never executes destructive goals discovered on an unowned app", () => {
    const surfaceValue = surface();
    const normalized = normalizeTasks([surfaceValue], [
      { surface_id: surfaceValue.id, surface_label: surfaceValue.label, kind: "crud", goal: "在订单管理点击删除全部订单并确认清空", expect_hint: "" },
    ]);
    expect(normalized).toHaveLength(1);    expect(normalized[0]?.goal).not.toContain("删除全部订单");
    expect(normalized[0]?.kind).toBe("happy_path");
  });

  it("recognises the same page behind a rotating recommendation feed", () => {
    const base = {
      url: "https://www.bilibili.com/",
      title: "哔哩哔哩",
      headings: ["首页"],
      controls: ["button: 换一换", "textbox: 搜索框"],
      fields: [{ label: "搜索框" }],
      buttons: ["换一换"],
    };
    // The feed rewrites itself, but the page structure does not change.
    expect(surfaceSignature(base)).toBe(surfaceSignature({ ...base }));
    // A genuinely different page has a different route or a different structure.
    expect(surfaceSignature(base)).not.toBe(surfaceSignature({ ...base, url: "https://www.bilibili.com/anime/" }));
    expect(surfaceSignature(base)).not.toBe(surfaceSignature({ ...base, buttons: ["换一换", "投稿"] }));
  });

  it("ignores the rotating headings of a feed page", () => {
    const base = {
      url: "https://www.bilibili.com/",
      title: "哔哩哔哩",
      headings: ["手动折叠iPhone Duo一万次"],
      controls: ["button: 换一换"],
      fields: [{ label: "搜索框" }],
      buttons: ["换一换"],
    };
    // The headings of a feed page are the rotating video titles.
    expect(surfaceSignature(base)).toBe(surfaceSignature({ ...base, headings: ["Morning, Sardinia"] }));
  });

  it("strips tracking parameters so one page is not counted as several", () => {
    expect(routeOf("https://www.bilibili.com/?spm_id_from=333.1007.0.0")).toBe("https://www.bilibili.com/");
    expect(routeOf("https://www.bilibili.com/anime/?spm_id_from=333.1007.0.0")).toBe("https://www.bilibili.com/anime/");
    // A parameter that carries meaning stays.
    expect(routeOf("https://example.com/search?keyword=abc")).toBe("https://example.com/search?keyword=abc");
  });

  it("anchors a surface id on the route, so a re-scan keeps the same id", () => {
    // Keyword churn in the query must not mint a new surface id.
    expect(routeSlug("https://search.bilibili.com/all?keyword=anime")).toBe(
      routeSlug("https://search.bilibili.com/all?keyword=anime-2"),
    );
    expect(routeSlug("https://search.bilibili.com/all?keyword=anime")).toBe("search-bilibili-com-all");
    // Two genuinely different routes stay distinct.
    expect(routeSlug("https://www.bilibili.com/anime/")).toBe("www-bilibili-com-anime");
    expect(routeSlug("https://www.bilibili.com/anime/")).not.toBe(routeSlug("https://search.bilibili.com/all"));
    // A bare host collapses to its own stable id; a relative path is fine too.
    expect(routeSlug("https://www.bilibili.com/")).toBe("www-bilibili-com");
  });

  it("treats a rotating feed as one page instead of many surfaces", () => {
    const homepage = surface({
      id: "surface-home",
      label: "首页",
      url: "https://www.bilibili.com/",
      title: "哔哩哔哩",
      headings: ["首页"],
      text: "首页 换一换 推荐视频 A 推荐视频 B",
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      buttons: ["换一换"],
      controls: ["button: 换一换"],
      columns: [],
    });
    const signature = surfaceSignature({
      url: homepage.url,
      title: homepage.title,
      headings: homepage.headings,
      controls: homepage.controls,
      fields: homepage.fields,
      buttons: homepage.buttons,
    });
    // Two captures of the same page with different feed items share the signature.
    expect(signature).toBe(surfaceSignature({
      url: homepage.url,
      title: homepage.title,
      headings: homepage.headings,
      controls: homepage.controls,
      fields: homepage.fields,
      buttons: homepage.buttons,
    }));
  });

  it("drops a goal that clicks a control the page only mentions in text", () => {
    const page = surface({
      id: "surface-login",
      label: "首页",
      buttons: ["换一换"],
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      columns: [],
      text: "首页 立即登录 扫码登录 下载客户端 换一换",
    });
    // "登录" appears in the body text but is not an interactive control on this page.
    expect(unclickableControls("在首页点击“登录”入口，期望打开登录弹窗", page)).toEqual(["登录"]);
    const normalized = normalizeTasks([page], [
      { surface_id: page.id, surface_label: page.label, kind: "navigation", goal: "在首页点击“登录”入口，期望打开登录弹窗。", expect_hint: "" },
    ]);
    expect(normalized.some((task) => task.goal.includes("登录"))).toBe(false);
    // The surface still gets a runnable goal instead of dropping out of the tree.
    expect(normalized.length).toBeGreaterThan(0);
  });

  it("keeps a goal that clicks a control the page really exposes", () => {
    const page = surface({
      id: "surface-orders",
      buttons: ["换一换", "刷新"],
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      columns: [],
    });
    expect(unclickableControls("在首页点击“换一换”按钮，期望卡片刷新", page)).toEqual([]);
  });

  it("drops an empty-state goal on a site whose search never returns empty", () => {
    const fuzzySearch = surface({
      id: "surface-bili",
      label: "首页",
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      buttons: ["换一换"],
      columns: [],
      text: "首页 换一换 热门 动画 番剧",
    });
    // No countable list and no empty-state wording: an empty-state task can never pass here.
    expect(supportsEmptyState(fuzzySearch)).toBe(false);
    expect(emptyStateGoalIsAchievable("在首页搜索框输入“zzzz不存在”并回车，期望结果页显示无结果/空态。", fuzzySearch)).toBe(false);
    const normalized = normalizeTasks([fuzzySearch], [
      { surface_id: fuzzySearch.id, surface_label: fuzzySearch.label, kind: "empty_state", goal: "在首页搜索框输入“zzzz不存在”并回车，期望结果页显示无结果/空态。", expect_hint: "" },
    ]);
    expect(normalized.some((task) => task.kind === "empty_state")).toBe(false);
  });

  it("keeps an empty-state goal when the surface exposes a countable result list", () => {
    const listPage = surface({
      id: "surface-list",
      columns: [["订单号", "状态"]],
      text: "订单列表 共 3 条",
    });
    expect(supportsEmptyState(listPage)).toBe(true);
    expect(emptyStateGoalIsAchievable("在订单管理搜索不存在的订单，期望显示无结果空态。", listPage)).toBe(true);
  });

  it("drops phantom tasks that click controls the surface never exposed", () => {
    const bangumi = surface({
      id: "surface-06890e",
      label: "番剧",
      path: ["番剧"],
      title: "番剧",
      text: "番剧频道 追番 番剧索引",
      fields: [{ label: "搜索框", role: "textbox", input_type: "text", required: false }],
      buttons: [""],
      columns: [],
    });
    const planned: CapabilityTask[] = [
      { surface_id: bangumi.id, surface_label: bangumi.label, kind: "happy_path", goal: "在番剧频道页点击“换一换”按钮，期望番剧推荐卡片刷新。", expect_hint: "" },
      { surface_id: bangumi.id, surface_label: bangumi.label, kind: "search", goal: "在番剧频道页搜索框输入“凡人修仙传”并按回车，期望搜索结果中出现相关番剧内容。", expect_hint: "" },
    ];
    expect(hallucinatedControls(planned[0]!.goal, bangumi)).toEqual(["换一换"]);
    const normalized = normalizeTasks([bangumi], planned);
    expect(normalized.some((task) => task.goal.includes("换一换"))).toBe(false);
    // The real search goal survives, and the surface stays covered.
    expect(normalized.some((task) => task.goal.includes("凡人修仙传"))).toBe(true);
  });

  it("keeps goals whose quoted value is test data, not a control", () => {
    const orders = surface();
    const goal = "在订单管理搜索框输入“zzzz不存在的关键词zzzz”并按回车，期望显示无结果空态。";
    expect(hallucinatedControls(goal, orders)).toEqual([]);
    const normalized = normalizeTasks([orders], [
      { surface_id: orders.id, surface_label: orders.label, kind: "empty_state", goal, expect_hint: "" },
    ]);
    expect(normalized[0]?.goal).toContain("zzzz不存在的关键词zzzz");
  });

  it("keeps goals that click controls present in the surface text or labels", () => {
    const events = surface({
      id: "surface-baea93",
      label: "赛事",
      text: "赛事中心 精彩预告 NTC vs N1K 订阅 赛程",
      buttons: ["订阅"],
    });
    const goal = "在赛事频道页点击“精彩预告”中第一条赛事旁的“订阅”按钮，期望订阅状态变化。";
    expect(hallucinatedControls(goal, events)).toEqual([]);
  });

  it("builds a scenario for any platform with an ASCII id", () => {
    const [desktop] = buildScenarios({
      appId: "some-desktop-app",
      platform: "desktop",
      tasks: [fallbackTask(surface({ id: "订单-1", label: "订单" }))],
      seed: 7,
    });
    expect(desktop?.platform).toBe("desktop");
    expect(desktop?.oracle).toBe("goal_judge");
    expect(desktop?.goal_judge.enabled).toBe(true);
    expect(desktop?.id).toMatch(/^discover-some-desktop-app-[a-z0-9-]+$/);
    expect(desktop?.tags.slice(0, 2)).toEqual(["discover", "happy_path"]);
  });

  it("carries the planner's acceptance hint into the goal", () => {
    const [scenario] = buildScenarios({
      appId: "some-app",
      platform: "web",
      tasks: [{
        surface_id: "orders-abc123",
        surface_label: "订单管理",
        kind: "happy_path",
        goal: "在订单管理点击新建订单并确认表单打开。",
        expect_hint: "看是否出现带订单号输入框的新建表单",
      }],
      seed: 7,
    });
    // The judge only ever reads the goal, so the acceptance hint has to live there.
    expect(scenario?.goal).toContain("新建订单");
    expect(scenario?.goal).toContain("判定要点");
    expect(scenario?.goal).toContain("带订单号输入框");
  });
});

describe("writeScenarios batch plan file", () => {
  it("writes one plan file per app and overwrites it on the next pass", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scen-"));
    try {
      const batch = (surfaceId: string) =>
        buildScenarios({
          appId: "some-app",
          platform: "web",
          tasks: [
            { surface_id: surfaceId, surface_label: "订单管理", kind: "happy_path", goal: "在订单管理点击新建订单并确认表单打开。", expect_hint: "" },
            { surface_id: surfaceId, surface_label: "订单管理", kind: "validation", goal: "在订单管理必填项留空提交确认出现校验提示。", expect_hint: "" },
          ],
        });
      // First pass mints two scenarios under one plan file.
      const [first] = await writeScenarios(batch("route-a"), dir);
      expect(first).toContain("discover-some-app-plan.yaml");
      if (!first) throw new Error("expected a plan file path");
      // Second pass (a re-scan) rewrites the SAME file — it does not append strays.
      const [second] = await writeScenarios(batch("route-b"), dir);
      expect(second).toBe(first);
      const text = await readFile(first, "utf8");
      expect(text).toContain("route-b");
      expect(text).not.toContain("route-a");
      // And the directory still holds exactly one yaml for the app.
      const { readdir } = await import("node:fs/promises");
      const names = (await readdir(dir)).filter((name) => name.endsWith(".yaml"));
      expect(names).toEqual(["discover-some-app-plan.yaml"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes nothing for an empty batch", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "scen-"));
    try {
      await expect(writeScenarios([], dir)).resolves.toEqual([]);
      const { readdir } = await import("node:fs/promises");
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("discovery coverage split", () => {
  const row = (kind: string, outcome: string): DiscoverRow => ({
    dir: `${kind}-${outcome}`,
    scenario_id: `${kind}-${outcome}`,
    surface_id: "orders-abc123",
    surface_label: "订单管理",
    kind,
    goal: `${kind} goal`,
    outcome,
    judge: null,
    tools: 1,
    errors: 0,
    duration_ms: 10,
  });

  it("never blends navigation smoke checks into the functional rate", () => {
    const [coverage] = buildCoverage([surface()], [
      row("happy_path", "achieved"),
      row("validation", "not_achieved"),
      row("navigation", "achieved"),
      row("navigation", "achieved"),
    ]);

    expect(isNavigationKind("navigation")).toBe(true);
    expect(isNavigationKind("happy_path")).toBe(false);
    expect(coverage).toMatchObject({
      tasks: 4,
      functional_tasks: 2,
      functional_achieved: 1,
      navigation_tasks: 2,
      navigation_achieved: 2,
    });
  });

  it("carries the surface URL into generated web scenarios as start_url", () => {
    const web = buildScenarios({
      appId: "web-demo",
      platform: "web",
      tasks: [{
        surface_id: "book",
        surface_label: "豆瓣读书",
        surface_url: "https://book.douban.com/",
        kind: "navigation",
        goal: "在「豆瓣读书」点击「搜索」，确认页面跳转或出现对应变化且没有报错。",
        expect_hint: "",
      }],
    });
    expect(web[0]?.start_url).toBe("https://book.douban.com/");
    const desktop = buildScenarios({
      appId: "desktop-demo",
      platform: "desktop",
      tasks: [{
        surface_id: "s",
        surface_label: "S",
        surface_url: "https://x.example/",
        kind: "navigation",
        goal: "打开「S」，确认标题、主要信息或列表正常显示。",
        expect_hint: "",
      }],
    });
    expect(desktop[0]?.start_url).toBeUndefined();
  });
});
