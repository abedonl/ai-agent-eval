import { currentPage, currentWebEnvironment } from "../web/browser.ts";
import type { VisualShot } from "./schema.ts";
import { cropTop, decodePng, encodePng } from "./png.ts";
import type { VisualEnvironment } from "./store.ts";

/**
 * Screenshot capture for visual regression (web surfaces only, for now).
 *
 * `scale: "css"` is the important part: it makes the image 1× CSS pixels even on a 2× display,
 * so the same page produces the same baseline on a laptop and on a CI runner. A retina-sized
 * baseline that only matches one machine is worse than no baseline.
 *
 * Masks are painted out by Playwright before the shot instead of being ignored: a clock, a
 * relative timestamp or a rotating banner would otherwise turn every run into a diff.
 */

export interface CapturedShot {
  png: Buffer;
  width: number;
  height: number;
  environment: VisualEnvironment;
}

export async function captureVisualShot(shot: VisualShot, options: { maxHeight: number }): Promise<CapturedShot> {
  const page = currentPage();
  const env = currentWebEnvironment();
  const viewport = page.viewportSize() ?? { width: env.width, height: env.height };
  const dpr = await page.evaluate(() => window.devicePixelRatio).catch(() => 1);
  const masks = shot.masks.map((selector) => page.locator(selector));
  const common = {
    animations: "disabled" as const,
    caret: "hide" as const,
    mask: masks,
    maskColor: "#ff00ff",
    scale: "css" as const,
  };

  let buffer: Buffer;
  if (shot.scope === "element") {
    buffer = await page.locator(shot.selector!).screenshot(common);
  } else {
    buffer = await page.screenshot({ ...common, fullPage: shot.scope === "full_page" });
  }

  let image = decodePng(buffer);
  if (image.height > options.maxHeight) {
    image = cropTop(image, options.maxHeight);
    buffer = encodePng(image);
  }
  return {
    png: buffer,
    width: image.width,
    height: image.height,
    environment: {
      browser: env.browser,
      // Keyed on the *viewport*, never on the captured image size: an element that grows is a
      // layout change that must surface as `size_mismatch`. Keying on the image size would file
      // that regression as a brand-new baseline — the silent path this feature exists to close.
      width: viewport.width,
      height: viewport.height,
      dpr: Number.isInteger(dpr) ? dpr : Math.round(dpr * 100) / 100,
    },
  };
}
