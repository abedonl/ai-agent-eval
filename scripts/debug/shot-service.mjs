import { chromium } from "playwright";
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
await page.goto("file:///d:/agent/evaluation/eval/trees/service-demo-desktop.html", { waitUntil: "load" });
await page.waitForTimeout(500);
// count scene sections and overview
const info = await page.evaluate(() => {
  const scenes = document.querySelectorAll(".scene").length;
  const svgs = [...document.querySelectorAll(".scene svg")];
  return { scenes, svgs: svgs.length,
    firstSvgW: svgs[0]?.viewBox.baseVal.width, firstSvgH: svgs[0]?.viewBox.baseVal.height };
});
console.log("scenes:", JSON.stringify(info));
// screenshot the overview section (if present)
const ov = page.locator("#scene-overview svg");
if (await ov.count()) {
  await ov.scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.locator(".scene.overview").screenshot({ path: "d:/agent/evaluation/.screenshots/svc-overview.png" });
  console.log("overview shot done");
}
await browser.close();
