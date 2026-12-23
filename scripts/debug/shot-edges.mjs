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
    const title = (scene.querySelector("h2")?.textContent||"").slice(0,28);
    // get root node (id "root")
    const nodes = [...svg.querySelectorAll("g.node")].map(g=>{
      const d = JSON.parse(g.dataset.node);
      const rect = g.querySelector("rect");
      const r = rect?.getBoundingClientRect();
      return { id: d.id, x: r?.x, y: r?.y, w: r?.width, h: r?.height };
    });
    const root = nodes.find(n=>n.id==="root");
    // edges: paths ending at a node's left-center
    let rootKids = 0;
    for (const p of svg.querySelectorAll("path")) {
      const d = p.getAttribute("d")||"";
      // find the final L/M target (cx,cy)
      const m = d.match(/(?:L|M)([\d.]+),([\d.]+)\s*$/);
      if (!m) continue;
      const cx = parseFloat(m[1]), cy = parseFloat(m[2]);
      // a link ends at the child's left edge (x) mid-height (y+h/2)
      if (root && Math.abs(cx - root.x) < 2 && Math.abs(cy - (root.y + root.h/2)) < 2) rootKids++;
    }
    out.push({ title, rootKids });
  }
  return out;
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
