import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
await page.goto("http://127.0.0.1:4700/#/targets/demo-desktop", { waitUntil: "networkidle" });
await page.waitForSelector("#behavior-body svg", { timeout: 20000 });
await page.click('[data-action="behavior-zoom"][data-zoom="1"]');
await page.waitForTimeout(300);
const report = await page.evaluate(() => {
  const svg = document.querySelector("#behavior-body svg");
  const textNodes = [...svg.querySelectorAll("text")];
  // For each <text>, find its bounding client rect and the parent rect (node box)
  const rows = textNodes.map((t) => {
    const r = t.getBoundingClientRect();
    // the box is the preceding sibling rect within the same <g>
    const g = t.closest("g");
    const rect = g?.querySelector("rect");
    const br = rect?.getBoundingClientRect();
    return {
      text: t.textContent.slice(0, 26),
      cls: t.getAttribute("class"),
      // text overflow beyond box right edge (positive = spills out)
      overR: br ? +(r.right - br.right).toFixed(1) : null,
      underL: br ? +(r.left - br.left).toFixed(1) : null,
      boxW: br ? Math.round(br.width) : null,
      textW: Math.round(r.width),
    };
  });
  // only show rows with meaningful overflow
  const overflow = rows.filter(r => r.overR != null && r.overR > 1 || (r.underL != null && r.underL < 5));
  return { total: rows.length, overflow: overflow.slice(0, 40) };
});
console.log(JSON.stringify(report, null, 1));
await browser.close();
