import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
// .bh-tree shows the top-left of the svg at 100% zoom; capture it
await page.locator(".bh-tree").screenshot({ path: "d:/agent/evaluation/.screenshots/bh-2x-tl.png" });
// scroll the container to the right to see the fail nodes
await page.evaluate(() => {
  const el = document.querySelector(".bh-tree");
  el.scrollLeft = el.scrollWidth - el.clientWidth;
});
await page.waitForTimeout(300);
await page.locator(".bh-tree").screenshot({ path: "d:/agent/evaluation/.screenshots/bh-2x-tr.png" });
await browser.close();
console.log("done");
