import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 3 });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
// crop top-left: root + first few nodes
const box = await page.locator("#behavior-body svg").boundingBox();
await page.screenshot({ path: "d:/agent/evaluation/.screenshots/bh-hires-tl.png", clip: { x: box.x + 4, y: box.y + 4, width: 700, height: 420 } });
// also a middle-right region with fail nodes
await page.screenshot({ path: "d:/agent/evaluation/.screenshots/bh-hires-fr.png", clip: { x: box.x + 1100, y: box.y + 4, width: 800, height: 560 } });
await browser.close();
console.log("done", JSON.stringify(box));
