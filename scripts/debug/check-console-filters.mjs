// Throwaway check for the three console changes: URL sync, time range filter, report TOC.
import { chromium } from "playwright";

const base = "http://127.0.0.1:4700";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const problems = [];

await page.goto(`${base}/#/runs`, { waitUntil: "networkidle" });

await page.selectOption('select[data-filter="outcome"]', "achieved");
await page.waitForTimeout(600);
await page.selectOption('select[data-filter="range"]', "7d");
await page.waitForTimeout(800);

const hash = await page.evaluate(() => location.hash);
console.log("hash after filters:", hash);
if (!hash.includes("outcome=achieved")) problems.push("outcome 未写入 URL");
if (!hash.includes("range=7d")) problems.push("range 未写入 URL");

const rowsShown = await page.evaluate(() => document.querySelectorAll(".runs-table tbody tr").length);
console.log("rows shown:", rowsShown);

await page.reload({ waitUntil: "networkidle" });
const restored = await page.evaluate(() => ({
  outcome: document.querySelector('select[data-filter="outcome"]')?.value,
  range: document.querySelector('select[data-filter="range"]')?.value,
}));
console.log("after reload:", restored);
if (restored.outcome !== "achieved" || restored.range !== "7d") problems.push("刷新后筛选未恢复");

// Deep link with filters should scope the list too.
const deep = await browser.newPage();
await deep.goto(`${base}/#/runs?outcome=achieved&range=30d`, { waitUntil: "networkidle" });
const deepState = await deep.evaluate(() => document.querySelector('select[data-filter="range"]')?.value);
console.log("deep link range:", deepState);
if (deepState !== "30d") problems.push("分享链接未应用 range");
await deep.close();

// Report TOC
await page.goto(`${base}/#/targets/demo-desktop`, { waitUntil: "networkidle" });
await page.click('[data-action="report-target"]');
await page.waitForSelector(".report-toc .toc-item", { timeout: 10000 });
const toc = await page.evaluate(() => [...document.querySelectorAll(".report-toc .toc-item")].map((el) => el.textContent.trim()));
console.log("toc:", toc);
if (toc.length < 4) problems.push("报告目录条目过少");

await page.click(".report-toc .toc-item:nth-child(4)");
await page.waitForTimeout(900);
const scrolled = await page.evaluate(() => document.querySelector(".report-card .modal-body").scrollTop);
console.log("modal scrollTop after jump:", Math.round(scrolled));
if (scrolled < 100) problems.push("点击目录没有滚动");
await page.screenshot({ path: "artifacts/check-report-toc.png" });

await browser.close();
console.log(problems.length ? `FAIL: ${problems.join(" / ")}` : "PASS: 三项检查全部通过");
process.exit(problems.length ? 1 : 0);
