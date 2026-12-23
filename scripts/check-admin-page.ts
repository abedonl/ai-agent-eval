import { chromium } from "playwright";

const app = process.argv[2] ?? "web-t-bilibili-com";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors: string[] = [];
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`console: ${message.text()}`);
});
page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));

await page.goto(`http://127.0.0.1:4700/#/targets/${app}`, { waitUntil: "networkidle" });
await page.waitForSelector(".bh-node", { timeout: 20_000 });
await page.waitForTimeout(600);

const report = await page.evaluate(() => {
  const groups = Array.from(document.querySelectorAll<SVGGElement>(".bh-node"));
  const overflow: string[] = [];
  let rows = new Set<number>();
  let cols = new Set<number>();
  for (const group of groups) {
    const rect = group.querySelector("rect");
    if (!rect) continue;
    const box = rect.getBBox();
    rows.add(Math.round(rect.getAttribute("y") ?? "0"));
    cols.add(Math.round(rect.getAttribute("x") ?? "0"));
    for (const text of Array.from(group.querySelectorAll("text"))) {
      const width = text.getComputedTextLength();
      const x = Number(text.getAttribute("x") ?? "0");
      const boxLeft = Number(rect.getAttribute("x") ?? "0");
      const right = x + width;
      const limit = boxLeft + Number(rect.getAttribute("width") ?? "0");
      if (right > limit - 1) {
        overflow.push(`${text.textContent} 宽 ${width.toFixed(1)} 右边界 ${right.toFixed(1)} > ${limit.toFixed(1)}`);
      }
    }
  }
  const svg = document.querySelector<SVGSVGElement>("svg[data-behavior-svg]");
  const rootGroup = groups.find((group) => group.querySelector(".bh-title")?.textContent?.includes("行为空间"));
  const rootChildren = groups.filter((group) => {
    const box = group.querySelector("rect");
    if (!box) return false;
    return Number(box.getAttribute("x") ?? "0") > 0 && Math.round(Number(box.getAttribute("y") ?? "0")) !== Math.round(Number(rootGroup?.querySelector("rect")?.getAttribute("y") ?? "0"));
  }).length;
  return {
    nodes: groups.length,
    rows: rows.size,
    cols: cols.size,
    overflow,
    canvas: svg ? `${svg.getAttribute("width")}×${svg.getAttribute("height")}` : "none",
    title: document.querySelector(".bh-detail-label")?.textContent ?? "",
    meta: Array.from(document.querySelectorAll(".bh-meta span")).map((node) => node.textContent?.trim()).filter(Boolean),
    rootChildren,
  };
});

console.log(JSON.stringify(report, null, 2));
console.log(errors.length ? `页面错误:\n${errors.join("\n")}` : "页面无 JS 错误");

const tree = await page.$(".bh-tree");
await tree?.screenshot({ path: `artifacts/behavior-${app}.png` });
await browser.close();
