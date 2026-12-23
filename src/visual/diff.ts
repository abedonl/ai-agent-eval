import { encodePng, type RasterImage } from "./png.ts";

/**
 * Pixel comparison for visual regression.
 *
 * Two deliberate choices:
 * - A per-channel tolerance instead of exact equality. Font antialiasing and GPU rasterisation
 *   differ by a few levels between machines even for identical layouts; exact matching would
 *   produce a diff on every run and teach people to ignore the gate.
 * - Only RGB is compared. Screenshots are opaque, so alpha carries no product meaning here.
 */

export interface DiffOptions {
  /** 0..1: a channel difference at or below this fraction of 255 counts as equal. */
  pixelTolerance?: number;
  /** 0..1: allowed fraction of changed pixels. */
  maxChangedRatio?: number;
}

export interface DiffBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiffResult {
  size_mismatch: boolean;
  /** Allowed fraction, echoed so the artifact explains its own verdict. */
  threshold: number;
  total_pixels: number;
  changed_pixels: number;
  changed_ratio: number;
  max_channel_delta: number;
  bounds: DiffBounds | null;
  /** White canvas with changed pixels in red; null when the sizes differ. */
  diff_image: RasterImage | null;
}

const RED = [220, 38, 38] as const;

export function diffRasters(baseline: RasterImage, current: RasterImage, options: DiffOptions = {}): DiffResult {
  const tolerance = Math.round((options.pixelTolerance ?? 0.1) * 255);
  const threshold = options.maxChangedRatio ?? 0.002;
  if (baseline.width !== current.width || baseline.height !== current.height) {
    return {
      size_mismatch: true,
      threshold,
      total_pixels: Math.max(baseline.width * baseline.height, current.width * current.height),
      changed_pixels: 0,
      changed_ratio: 1,
      max_channel_delta: 255,
      bounds: null,
      diff_image: null,
    };
  }
  const { width, height } = current;
  const total = width * height;
  const out = Buffer.alloc(total * 4);
  let changed = 0;
  let maxDelta = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let index = 0; index < total; index += 1) {
    const offset = index * 4;
    const dr = Math.abs(baseline.data[offset]! - current.data[offset]!);
    const dg = Math.abs(baseline.data[offset + 1]! - current.data[offset + 1]!);
    const db = Math.abs(baseline.data[offset + 2]! - current.data[offset + 2]!);
    const delta = Math.max(dr, dg, db);
    if (delta > maxDelta) maxDelta = delta;
    const differs = delta > tolerance;
    if (differs) {
      changed += 1;
      const x = index % width;
      const y = (index - x) / width;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    // The artifact is for human eyes: changed pixels red on white, everything else blank.
    const color = differs ? RED : [255, 255, 255];
    out[offset] = color[0]!;
    out[offset + 1] = color[1]!;
    out[offset + 2] = color[2]!;
    out[offset + 3] = 255;
  }
  return {
    size_mismatch: false,
    threshold,
    total_pixels: total,
    changed_pixels: changed,
    changed_ratio: total === 0 ? 0 : changed / total,
    max_channel_delta: maxDelta,
    bounds: changed === 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    diff_image: { width, height, data: out },
  };
}

export function encodeDiffImage(result: DiffResult): Buffer | null {
  return result.diff_image ? encodePng(result.diff_image) : null;
}

/** Human-readable verdict, used by the console and the CLI so both say the same thing. */
export function describeDiff(result: DiffResult): string {
  if (result.size_mismatch) return "尺寸与基线不一致（视口、缩放或页面高度变了）";
  const percent = (result.changed_ratio * 100).toFixed(3);
  const allowed = (result.threshold * 100).toFixed(3);
  const where = result.bounds
    ? `，范围 ${result.bounds.width}×${result.bounds.height} @ (${result.bounds.x},${result.bounds.y})`
    : "";
  return `${result.changed_pixels} 像素变化（${percent}%，允许 ${allowed}%${where}）`;
}
