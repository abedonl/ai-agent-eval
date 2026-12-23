/**
 * Text metrics for SVG flowcharts.
 *
 * The nodes are fixed-width boxes, so the label has to be clipped to the pixel
 * budget that is actually left inside the shape — counting characters is not
 * enough: a CJK glyph is about twice as wide as a latin one, so "18 characters"
 * overflows the box by more than half.
 *
 * Plain JavaScript on purpose: this module is imported by the browser bundle.
 */

/** Rough advance width of one character, in units of the font size. */
function advanceOf(char) {
  const code = char.codePointAt(0) ?? 0;
  // CJK ideographs, kana, hangul and fullwidth forms occupy a whole em.
  if (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  ) {
    return 1;
  }
  // Narrow latin glyphs that browsers squeeze.
  if ("iljt.,:;'`!|()[]{}/\\ ".includes(char)) return 0.3;
  if ("fIr".includes(char)) return 0.38;
  if (char >= "A" && char <= "Z") return 0.68;
  if (char >= "0" && char <= "9") return 0.56;
  return 0.54;
}

/** Estimated rendered width of `text` at `fontSize`, in pixels. */
export function textWidth(text, fontSize) {
  let width = 0;
  for (const char of String(text ?? "")) width += advanceOf(char) * fontSize;
  return width;
}

/**
 * Clips `text` to `maxWidth` pixels, appending an ellipsis when anything was
 * dropped. Returns the original string when it already fits.
 */
export function clipText(text, maxWidth, fontSize) {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!value) return "";
  if (textWidth(value, fontSize) <= maxWidth) return value;
  const ellipsis = "…";
  const budget = maxWidth - textWidth(ellipsis, fontSize);
  if (budget <= 0) return ellipsis;
  let width = 0;
  let out = "";
  for (const char of value) {
    const advance = advanceOf(char) * fontSize;
    if (width + advance > budget) break;
    out += char;
    width += advance;
  }
  return out.trimEnd() + ellipsis;
}
