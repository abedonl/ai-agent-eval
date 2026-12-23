import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
// 100% zoom
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
const tree = page.locator(".bh-tree");
await tree.scrollIntoViewIfNeeded();
await tree.screenshot({ path: "d:/agent/evaluation/.screenshots/bh-zoom100.png" });
// also get natural svg size for analysis
const dims = await page.evaluate(() => {
  const svg = document.querySelector("#behavior-body svg");
  return { w: svg?.viewBox.baseVal.width, h: svg?.viewBox.baseVal.height };
});
console.log("svg natural:", JSON.stringify(dims));
await browser.close();
