import { chromium } from "playwright";

const base = "http://127.0.0.1:4700";
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1500, height: 950 }, permissions: ["clipboard-read", "clipboard-write"] });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

const log = (ok, label, extra = "") => console.log(`${ok ? "PASS" : "FAIL"}  ${label}${extra ? "  " + extra : ""}`);

// 1. source filter: pick an experiment batch and confirm the table narrows
await page.goto(`${base}/#/runs`, { waitUntil: "networkidle" });
const target = "experiments/pilot-order-debounce/runs/full-v1/runs/p-hitech-highpatience-systematic/desktop-order-create-ab/r1";
await page.selectOption('[data-filter="source"]', target);
await page.waitForTimeout(900);
const rows = await page.locator("tr.clickable").count();
const sub = await page.locator("tr.clickable .cell-sub").first().textContent();
log(rows > 0 && rows <= 5, "按实验批次筛选", `rows=${rows} sub=${sub?.trim()}`);
log(!(sub || "").includes("experiments/"), "来源显示为人类可读标签", sub?.trim());
const hashHas = (await page.evaluate(() => location.hash)).includes("source=experiments");
log(hashHas, "筛选写入 URL");

// 2. run detail: title clamp + copy link
await page.locator("tr.clickable").first().click();
await page.waitForTimeout(900);
const titleLines = await page.evaluate(() => {
  const el = document.querySelector(".detail-title");
  return el ? Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)) : 0;
});
log(titleLines <= 2, "详情标题最多两行", `lines=${titleLines}`);
await page.click('[data-action="copy-run-link"]');
await page.waitForTimeout(400);
const clip = await page.evaluate(() => navigator.clipboard.readText().catch(() => ""));
log(clip.includes("#/runs/"), "复制链接", clip.slice(0, 60));

// 3. modal focus trap: open target report, tab through, focus must stay inside
await page.goto(`${base}/#/targets/demo-desktop`, { waitUntil: "networkidle" });
await page.waitForTimeout(600);
await page.click('[data-action="report-target"]');
await page.waitForTimeout(900);
const firstFocus = await page.evaluate(() => document.activeElement?.tagName + "/" + (document.activeElement?.className || ""));
for (let i = 0; i < 12; i += 1) await page.keyboard.press("Tab");
const stillInside = await page.evaluate(() => document.querySelector("#modal")?.contains(document.activeElement));
log(stillInside, "Tab 不逃出弹窗", firstFocus);
await page.keyboard.press("Escape");
await page.waitForTimeout(300);
const closed = await page.evaluate(() => document.querySelector("#modal")?.classList.contains("hidden"));
log(Boolean(closed), "Esc 关闭弹窗");

// 4. stability: trend uses list when few days
await page.goto(`${base}/#/stability`, { waitUntil: "networkidle" });
await page.waitForTimeout(600);
const trend = await page.evaluate(() => ({
  list: document.querySelectorAll(".trend-item").length,
  chart: document.querySelectorAll(".trend-col").length,
}));
log(trend.list > 0 && trend.chart === 0, "趋势在数据稀疏时改用日列表", JSON.stringify(trend));

console.log("page errors:", errors.length ? errors.join(" | ") : "none");
await browser.close();
