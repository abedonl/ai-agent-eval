import type { ComputerUseClient } from "../runtime/computer-use-adapter.ts";
import { decodePng } from "./png.ts";
import { environmentKey, type VisualEnvironment } from "./store.ts";
import type { DesktopCapture } from "./schema.ts";

/**
 * Desktop window evidence capture.
 *
 * This is deliberately *not* a baseline source. CUA reports DPI and devicePixelRatio as null,
 * owns the native resize, and does not guarantee paint freshness or absence of occlusion. A PNG
 * captured here is useful for a human reviewing what the window looked like at a step; comparing
 * it pixel-for-pixel against another machine would measure the capture pipeline, not the product.
 *
 * The environment key therefore uses a separate browser name and dpr=0 ("unknown") so desktop
 * evidence can never collide with a web baseline.
 */

export interface DesktopEvidenceShot {
  png: Buffer;
  width: number;
  height: number;
  environment: VisualEnvironment;
  key: string;
  capture: { max_long_edge: number; scale: number };
}

export async function captureDesktopEvidence(
  client: ComputerUseClient,
  address: string,
  config: DesktopCapture,
): Promise<DesktopEvidenceShot> {
  if (!address) throw new Error("没有窗口地址：无法截取桌面证据图");
  const view = `capture:${JSON.stringify({ maxLongEdge: config.max_long_edge, scale: config.scale })}`;
  const result = await client.call("computer_read", { path: address, views: [view] });
  if (result.isError) throw new Error(`computer_read 截图失败：${result.text}`);
  const image = result.images.find((item) => item.mimeType === "image/png");
  if (!image) {
    throw new Error(
      result.images.length > 0
        ? `桌面截图返回了 ${result.images.map((item) => item.mimeType).join("/")}，只接受 PNG`
        : "computer_read 没有返回图片块（可能未授权或窗口已关闭）",
    );
  }
  const png = Buffer.from(image.data, "base64");
  const decoded = decodePng(png);
  const environment: VisualEnvironment = {
    browser: "cua-desktop-evidence",
    width: decoded.width,
    height: decoded.height,
    // 0 is the explicit "unknown" sentinel: CUA does not publish DPI for desktop captures.
    dpr: 0,
  };
  return {
    png,
    width: decoded.width,
    height: decoded.height,
    environment,
    key: environmentKey(environment),
    capture: { max_long_edge: config.max_long_edge, scale: config.scale },
  };
}
