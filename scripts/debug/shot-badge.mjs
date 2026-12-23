import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 3 });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(400);
// compute screen coords of first flow-badge's ancestor g.node
const pos = await page.evaluate(() => {
  const badge = document.querySelector(".flow-badge");
  if (!badge) return null;
  const g = badge.closest("g.node");
  const r = g.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
console.log("pos:", JSON.stringify(pos));
if (pos) {
  // make sure it's in viewport; scroll the nearest .canvas so the node is visible
  await page.evaluate(({x,y}) => {
    const canvas = document.querySelector(".canvas");
    if (canvas) {
      canvas.scrollLeft = Math.max(0, x - 200);
      canvas.scrollTop = Math.max(0, y - 100);
    }
  }, pos);
  await page.waitForTimeout(300);
  const pos2 = await page.evaluate(() => {
    const badge = document.querySelector(".flow-badge");
    const g = badge.closest("g.node");
    const r = g.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  console.log("pos2:", JSON.stringify(pos2));
  await page.screenshot({ path: "d:/agent/evaluation/.screenshots/svc-badge.png", clip: { x: pos2.x - 30, y: pos2.y - 30, width: pos2.w + 60, height: pos2.h + 60 } });
}
await browser.close();
