import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 6 });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
// pick the root node g
const box = await page.evaluate(() => {
  const g = document.querySelector("g.bh-node");
  const r = g.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
await page.screenshot({ path: "d:/agent/evaluation/.screenshots/bh-one-root.png", clip: { x: box.x - 12, y: box.y - 12, width: box.w + 24, height: box.h + 24 } });
// a normal child node with run tag
const box2 = await page.evaluate(() => {
  const gs = [...document.querySelectorAll("g.bh-node")];
  const g = gs.find(x => x.querySelector(".bh-title")?.textContent.includes("computer_read"));
  const r = g.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
await page.screenshot({ path: "d:/agent/evaluation/.screenshots/bh-one-node.png", clip: { x: box2.x - 12, y: box2.y - 12, width: box2.w + 24, height: box2.h + 24 } });
await browser.close();
console.log("done");
