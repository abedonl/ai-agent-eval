import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 3 });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(400);
// measure vertical centering on ALL nodes across scenes
const report = await page.evaluate(() => {
  let over=0, under=0, gaps=[];
  for (const g of document.querySelectorAll("g.node")) {
    const rect = g.querySelector("rect");
    if (!rect) continue;
    const br = rect.getBoundingClientRect();
    const code = g.querySelector(".flow-code");
    const label = g.querySelector(".flow-label");
    if (code && label) {
      const cb = code.getBoundingClientRect(), tb = label.getBoundingClientRect();
      gaps.push({ top: +(cb.top-br.top).toFixed(1), bottom: +(br.bottom-tb.bottom).toFixed(1) });
    }
    for (const t of g.querySelectorAll("text")) {
      const r = t.getBoundingClientRect();
      if (r.right - br.right > 1) over++;
    }
  }
  const top = gaps.map(g=>g.top), bot = gaps.map(g=>g.bottom);
  const avg = a => (a.reduce((x,y)=>x+y,0)/a.length).toFixed(2);
  return { n: gaps.length, gapTopAvg: avg(top), gapBottomAvg: avg(bot), over };
});
console.log(JSON.stringify(report));
await browser.close();
