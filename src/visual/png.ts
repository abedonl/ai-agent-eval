import { deflateSync, inflateSync } from "node:zlib";

/**
 * Minimal PNG codec for screenshot comparison.
 *
 * Why not a library: the harness already runs Playwright, and an image dependency would be a
 * new supply-chain surface for two functions. Chromium writes 8-bit non-interlaced PNGs, and
 * the diff artifact only needs RGBA, so a narrow codec is enough — and it refuses anything
 * outside that profile instead of guessing.
 */

export interface RasterImage {
  width: number;
  height: number;
  /** RGBA, one byte per channel, row-major. */
  data: Buffer;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export function isPng(input: Buffer): boolean {
  return input.length > 8 && input.subarray(0, 8).equals(SIGNATURE);
}

export function decodePng(input: Buffer): RasterImage {
  if (!isPng(input)) throw new Error("不是 PNG：文件头不匹配");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  const idat: Buffer[] = [];
  while (offset + 8 <= input.length) {
    const length = input.readUInt32BE(offset);
    const type = input.toString("ascii", offset + 4, offset + 8);
    const body = input.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const bitDepth = body[8];
      colorType = body[9] ?? -1;
      const interlace = body[12];
      if (bitDepth !== 8) throw new Error(`只支持 8 位 PNG，实际 ${bitDepth} 位`);
      if (interlace !== 0) throw new Error("不支持隔行扫描 PNG");
      if (!(colorType in CHANNELS)) throw new Error(`不支持的 PNG 颜色类型 ${colorType}`);
    } else if (type === "IDAT") {
      idat.push(body);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  if (width === 0 || height === 0) throw new Error("PNG 缺少 IHDR");
  const channels = CHANNELS[colorType]!;
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = channels;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) {
    throw new Error(`PNG 数据不完整：期望 ${height * (stride + 1)} 字节，实际 ${raw.length}`);
  }
  const pixels = Buffer.alloc(width * height * bpp);
  let prev = Buffer.alloc(stride);
  for (let row = 0; row < height; row += 1) {
    const filter = raw[row * (stride + 1)]!;
    const line = raw.subarray(row * (stride + 1) + 1, row * (stride + 1) + 1 + stride);
    const out = pixels.subarray(row * stride, (row + 1) * stride);
    unfilter(filter, line, prev, out, bpp);
    prev = out;
  }
  return { width, height, data: toRgba(pixels, width, height, colorType) };
}

function unfilter(filter: number, line: Buffer, prev: Buffer, out: Buffer, bpp: number): void {
  for (let index = 0; index < line.length; index += 1) {
    const x = line[index]!;
    const left = index >= bpp ? out[index - bpp]! : 0;
    const up = prev[index] ?? 0;
    const upLeft = index >= bpp ? (prev[index - bpp] ?? 0) : 0;
    let value: number;
    switch (filter) {
      case 0: value = x; break;
      case 1: value = x + left; break;
      case 2: value = x + up; break;
      case 3: value = x + ((left + up) >> 1); break;
      case 4: value = x + paeth(left, up, upLeft); break;
      default: throw new Error(`未知 PNG 行过滤类型 ${filter}`);
    }
    out[index] = value & 0xff;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Expand whatever channel layout the file uses into RGBA, so the diff has one input shape. */
function toRgba(pixels: Buffer, width: number, height: number, colorType: number): Buffer {
  if (colorType === 6) return Buffer.from(pixels);
  const out = Buffer.alloc(width * height * 4);
  const count = width * height;
  for (let index = 0; index < count; index += 1) {
    if (colorType === 0) {
      const gray = pixels[index]!;
      out[index * 4] = gray;
      out[index * 4 + 1] = gray;
      out[index * 4 + 2] = gray;
      out[index * 4 + 3] = 255;
    } else if (colorType === 4) {
      const gray = pixels[index * 2]!;
      out[index * 4] = gray;
      out[index * 4 + 1] = gray;
      out[index * 4 + 2] = gray;
      out[index * 4 + 3] = pixels[index * 2 + 1]!;
    } else {
      out[index * 4] = pixels[index * 3]!;
      out[index * 4 + 1] = pixels[index * 3 + 1]!;
      out[index * 4 + 2] = pixels[index * 3 + 2]!;
      out[index * 4 + 3] = 255;
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length, 0);
  const name = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, body])), 0);
  return Buffer.concat([length, name, body, crc]);
}

/** RGBA in, PNG out. Filter 0 on every row: the diff image is small and correctness beats size. */
export function encodePng(image: RasterImage): Buffer {
  const { width, height, data } = image;
  if (data.length !== width * height * 4) throw new Error("RGBA 数据长度与尺寸不符");
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (stride + 1)] = 0;
    data.copy(raw, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  }
  return Buffer.concat([
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Keep only the top `maxHeight` rows: a full-page shot of a long list is not a useful baseline. */
export function cropTop(image: RasterImage, maxHeight: number): RasterImage {
  if (image.height <= maxHeight) return image;
  return {
    width: image.width,
    height: maxHeight,
    data: image.data.subarray(0, image.width * maxHeight * 4),
  };
}
