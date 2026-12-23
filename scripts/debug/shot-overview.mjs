import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(400);
const report = await page.evaluate(() => {
  const rows = [];
  for (const scene of document.querySelectorAll(".scene")) {
    const svg = scene.querySelector("svg");
    if (!svg) continue;
    const title = (scene.querySelector("h2")?.textContent||"").slice(0,30);
    const nodes = [...svg.querySelectorAll("g.node")];
    // children count keyed by parent data id
    const byId = new Map();
    for (const g of nodes) {
      const d = JSON.parse(g.dataset.node);
      byId.set(d.id, d);
    }
    // find the root node (kind root)
    const root = nodes.map(g=>JSON.parse(g.dataset.node)).find(n=>n.id==="root");
    const kidCount = root ? nodes.filter(g=>JSON.parse(g.dataset.node).parent_id==="root").length : -1;
    rows.push({ title, nodes: nodes.length, rootKids: kidCount });
  }
  return rows;
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
