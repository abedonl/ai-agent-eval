import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1100 }, deviceScaleFactor: 3 });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(400);
// find a badge node via data-node JSON (node with finding_id)
const info = await page.evaluate(() => {
  const gs = [...document.querySelectorAll("g.node")];
  const target = gs.find(g => {
    const d = JSON.parse(g.dataset.node);
    return d.finding;
  });
  if (!target) return null;
  const r = target.getBoundingClientRect();
  const canvas = target.closest(".canvas");
  return { x: r.x, y: r.y, w: r.width, h: r.height, canvasX: canvas?.getBoundingClientRect().x, canvasY: canvas?.getBoundingClientRect().y };
});
if (!info) { console.log("no badge node"); await browser.close(); process.exit(0); }
console.log("badge node at", JSON.stringify(info));
// scroll the .canvas so node is near top-left of viewport
await page.evaluate(({x,y}) => {
  const canvas = document.querySelector(".canvas");
  if (canvas) { canvas.scrollLeft += x - 300; canvas.scrollTop += y - 150; }
}, info);
await page.waitForTimeout(300);
const info2 = await page.evaluate(() => {
  const gs = [...document.querySelectorAll("g.node")];
  const target = gs.find(g => { const d=JSON.parse(g.dataset.node); return d.finding; });
  const r = target.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
});
console.log("after scroll", JSON.stringify(info2));
await page.screenshot({ path: "d:/agent/evaluation/.screenshots/svc-badge2.png", clip: { x: info2.x - 20, y: info2.y - 20, width: info2.w + 40, height: info2.h + 40 } });
await browser.close();
