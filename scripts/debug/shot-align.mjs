import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
const report = await page.evaluate(() => {
  const svg = document.querySelector("#behavior-body svg");
  const rows = [];
  for (const g of svg.querySelectorAll("g.bh-node")) {
    const rect = g.querySelector("rect");
    if (!rect) continue;
    const br = rect.getBoundingClientRect();
    const ts = [...g.querySelectorAll("text")];
    const code = ts.find(t => t.classList.contains("bh-code"));
    const title = ts.find(t => t.classList.contains("bh-title"));
    const cb = code?.getBoundingClientRect();
    const tb = title?.getBoundingClientRect();
    rows.push({
      label: (title?.textContent||"").slice(0,22),
      // vertical: text block top & bottom relative to box
      gapTop: cb ? +(cb.top - br.top).toFixed(1) : null,
      gapBottom: tb ? +(br.bottom - tb.bottom).toFixed(1) : null,
      // code bottom to title top
      midGap: (cb && tb) ? +(tb.top - cb.bottom).toFixed(1) : null,
      boxH: Math.round(br.height),
    });
  }
  // summarize
  const gt = rows.filter(r=>r.gapTop!=null).map(r=>r.gapTop);
  const gb = rows.filter(r=>r.gapBottom!=null).map(r=>r.gapBottom);
  const avg = a => a.length ? (a.reduce((x,y)=>x+y,0)/a.length).toFixed(2) : null;
  const min = a => a.length ? Math.min(...a) : null;
  const max = a => a.length ? Math.max(...a) : null;
  return { n: rows.length, gapTop: {avg:avg(gt),min:min(gt),max:max(gt)}, gapBottom:{avg:avg(gb),min:min(gb),max:max(gb)}, sample: rows.slice(0,10) };
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
