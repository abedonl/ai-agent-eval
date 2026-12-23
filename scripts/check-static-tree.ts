import { chromium } from "playwright";

const file = process.argv[2] ?? "eval/trees/service-web-t-bilibili-com.html";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors: string[] = [];
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`console: ${message.text()}`);
});
page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));

await page.goto(`http://127.0.0.1:4700/files?path=${encodeURIComponent(file)}`, { waitUntil: "networkidle" });
await page.waitForSelector("g.node", { timeout: 20_000 });
await page.waitForTimeout(400);

const report = await page.evaluate(() => {
  const groups = Array.from(document.querySelectorAll<SVGGElement>("g.node"));
  const overflow: string[] = [];
  const badgeOverlap: string[] = [];
  let nodes = 0;
  let rows = new Set<number>();
  for (const group of groups) {
    const rect = group.querySelector("rect");
    if (!rect) continue;
    nodes += 1;
    rows.add(Math.round(Number(rect.getAttribute("y") ?? "0")));
    const boxLeft = Number(rect.getAttribute("x") ?? "0");
    const boxRight = boxLeft + Number(rect.getAttribute("width") ?? "0");
    const label = group.querySelector(".flow-label");
    const code = group.querySelector(".flow-code");
    for (const text of Array.from(group.querySelectorAll("text"))) {
      const x = Number(text.getAttribute("x") ?? "0");
      const right = x + text.getComputedTextLength();
      if (right > boxRight - 1) {
        overflow.push(`${text.textContent} 右边界 ${right.toFixed(1)} > ${boxRight.toFixed(1)}`);
      }
    }
    const badge = group.querySelector(".flow-badge");
    if (badge && code) {
      // The badge shares the code line; it must not sit on top of it.
      const badgeLeft = badge.getBBox().x;
      const codeRight = code.getBBox().x + code.getBBox().width;
      if (badgeLeft < codeRight) badgeOverlap.push(`${code.textContent} 与 badge 重叠`);
    }
    if (badge && label) {
      // The badge lives on the code line; the title is a line lower, so the two
      // may overlap horizontally but never vertically.
      const badgeBottom = badge.getBBox().y + badge.getBBox().height;
      const labelTop = label.getBBox().y;
      if (badgeBottom > labelTop) badgeOverlap.push(`${label.textContent} 与 badge 垂直重叠`);
    }
  }
  // Branch structure: SVG paths connect parent-right-edge to child-left-edge.
  // Reconstruct parent -> children by matching endpoints to node rectangles,
  // which avoids depending on any debug-only attributes in the SVG.
  const overview = document.querySelector("section.overview");
  const svg = overview?.querySelector("svg");
  const nodesInOverview = Array.from(overview?.querySelectorAll<SVGGElement>("g.node[data-node]") ?? []).map((g) => {
    const rect = g.querySelector("rect")!;
    const data = JSON.parse(g.getAttribute("data-node") ?? "{}");
    return {
      id: data.id as string,
      x: Number(rect.getAttribute("x")),
      y: Number(rect.getAttribute("y")),
      w: Number(rect.getAttribute("width")),
      h: Number(rect.getAttribute("height")),
    };
  });
  const childCount = new Map<string, number>();
  const edgePaths = Array.from(svg?.querySelectorAll<SVGPathElement>("path[d^='M']") ?? []);
  let edges = 0;
  for (const path of edgePaths) {
    const d = path.getAttribute("d") ?? "";
    const m = d.match(/^M([\d.]+),([\d.]+)/);
    const parts = d.match(/L([\d.]+),([\d.]+)\s*$/); // last L = child left edge
    if (!m || !parts) continue;
    const parent = nodesInOverview.find((n) => Math.abs(Number(m[1]) - (n.x + n.w)) < 1.5 && Math.abs(Number(m[2]) - (n.y + n.h / 2)) < 1.5);
    const child = nodesInOverview.find((n) => Math.abs(Number(parts[1]) - n.x) < 1.5 && Math.abs(Number(parts[2]) - (n.y + n.h / 2)) < 1.5);
    if (!parent || !child) continue;
    edges += 1;
    childCount.set(parent.id, (childCount.get(parent.id) ?? 0) + 1);
  }
  const root = nodesInOverview.find((n) => n.id === "root");
  const svgs = document.querySelectorAll("svg");
  return {
    nodes,
    sections: document.querySelectorAll("section.scene").length,
    rows: rows.size,
    overflow,
    badgeOverlap,
    svgs: svgs.length,
    header: document.querySelector(".meta")?.textContent?.trim() ?? "",
    overview: {
      total: nodesInOverview.length,
      edges,
      rootId: root?.id ?? null,
      rootChildren: root ? (childCount.get(root.id) ?? 0) : 0,
      branchPoints: Array.from(childCount.values()).filter((n) => n > 1).length,
      maxFanout: Math.max(0, ...childCount.values()),
    },
    toc: Array.from(document.querySelectorAll(".toc-item")).map((item) => item.textContent?.replace(/\s+/g, " ").trim()),
  };
});

console.log(JSON.stringify(report, null, 2));
console.log(errors.length ? `页面错误:\n${errors.join("\n")}` : "页面无 JS 错误");
const shot = await page.$("section.overview") ?? await page.$("section.scene");
if (shot) await shot.screenshot({ path: "artifacts/static-tree-section.png" });
// Natural size, cropped: the fit-to-width view is too small to judge alignment.
await page.evaluate(() => {
  document.body.classList.add("actual");
  const el = document.querySelector("section.overview") ?? document.querySelector("section.scene");
  if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 60);
});
await page.waitForTimeout(300);
await page.screenshot({ path: "artifacts/static-tree-actual.png" });
await browser.close();
