import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(400);
const report = await page.evaluate(() => {
  const out = [];
  for (const scene of document.querySelectorAll(".scene")) {
    const svg = scene.querySelector("svg");
    if (!svg) continue;
    const title = scene.querySelector("h2")?.textContent?.slice(0, 40);
    // count root children
    let rootKids = -1;
    const gs = [...svg.querySelectorAll("g.node")];
    // text overflow across all text in this scene
    let over = 0, under = 0, spill = [];
    for (const g of gs) {
      const rect = g.querySelector("rect");
      if (!rect) continue;
      const br = rect.getBoundingClientRect();
      for (const t of g.querySelectorAll("text")) {
        const r = t.getBoundingClientRect();
        if (r.right - br.right > 1) { over++; if (spill.length < 6) spill.push(t.textContent.slice(0,30)+`+${(r.right-br.right).toFixed(0)}`); }
        if (r.left - br.left < 2) under++;
      }
    }
    out.push({ title, nodes: gs.length, over, under, spill });
  }
  return out;
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
