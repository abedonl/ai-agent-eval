import { mulberry32 } from "../util/random.ts";

/**
 * Deterministic input data for a run (plan §4.1 `data`).
 * The agent decides how to use it, but the values themselves must be reproducible by seed.
 */
export interface GeneratedData {
  seed: number;
  generator: string;
  phone: string;
  /** Named edge inputs the persona may choose to exercise. */
  edge_inputs: Record<string, string>;
}

const MOBILE_PREFIX = ["3", "5", "7", "8", "9"];

function adultPhone(random: () => number): string {
  const prefix = MOBILE_PREFIX[Math.floor(random() * MOBILE_PREFIX.length)]!;
  let rest = "";
  for (let index = 0; index < 9; index += 1) rest += Math.floor(random() * 10);
  return `1${prefix}${rest}`;
}

const LONG_TEXT_POOL = "这是一段用于测试输入长度与展示截断效果的中文文本，包含标点与数字12345。";

function longText(rng: () => number, length: number): string {
  let out = "";
  while (out.length < length) out += LONG_TEXT_POOL;
  // Vary the tail deterministically so two runs with different seeds differ but each seed is stable.
  const tail = Math.floor(rng() * 1000);
  return `${out.slice(0, length)}${tail}`;
}

export function generateData(input: { seed: number; generator: string; edge_inputs: string[] }): GeneratedData {
  if (input.generator !== "zh_adult") {
    throw new Error(`Unknown data generator "${input.generator}". Known: zh_adult`);
  }
  const rng = mulberry32(input.seed);
  const edge: Record<string, string> = {};
  for (const name of input.edge_inputs) {
    if (name === "invalid_phone") edge.invalid_phone = "12345";
    else if (name === "long_text") edge.long_text = longText(rng, 120);
    else throw new Error(`Unknown edge input "${name}"`);
  }
  return { seed: input.seed, generator: input.generator, phone: adultPhone(rng), edge_inputs: edge };
}

/** Prompt block: the data is an input, not a hint about how to operate the UI. */
export function renderDataBlock(data: GeneratedData): string {
  const lines = [
    "## 本次 run 的输入数据（固定值，请直接使用）",
    `- 手机号：${data.phone}`,
  ];
  const edge = Object.entries(data.edge_inputs);
  if (edge.length) {
    lines.push(`- 边界输入（仅在你确实需要测试异常路径时使用）：${edge.map(([k, v]) => `${k}="${v}"`).join("，")}`);
  }
  return lines.join("\n");
}
