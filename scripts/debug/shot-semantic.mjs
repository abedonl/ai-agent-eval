import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop-semantic", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="fit"]');
await page.waitForTimeout(400);
await page.locator(".bh-tree").screenshot({ path: "d:/agent/evaluation/.screenshots/bh-semantic.png" });
const d = await page.evaluate(() => {
  const svg = document.querySelector("#behavior-body svg");
  const gs = [...svg.querySelectorAll("g.bh-node")];
  const parents = new Set(gs.map(g=>g.dataset.id));
  const roots = gs.filter(g => !g.dataset.id || true);
  return { nodes: gs.length, ids: gs.map(g=>g.dataset.id) };
});
console.log(JSON.stringify(d));
await browser.close();
