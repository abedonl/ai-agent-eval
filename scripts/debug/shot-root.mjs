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
    const title = (scene.querySelector("h2")?.textContent||"").slice(0,28);
    const nodes = [...svg.querySelectorAll("g.node")].map(g=>JSON.parse(g.dataset.node));
    const root = nodes.find(n=>n.id==="root") ?? nodes.find(n=>n.parent_id===null);
    if (!root) { rows.push({title, rootKids:-2, rootId:null}); continue; }
    const kidCount = nodes.filter(n=>n.parent_id===root.id).length;
    // count distinct parent ids
    const parents = new Set(nodes.map(n=>n.parent_id));
    rows.push({ title, nodes: nodes.length, rootKids: kidCount, rootId: root.id, distinctParents: parents.size });
  }
  return rows;
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
