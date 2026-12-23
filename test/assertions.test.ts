import { describe, expect, it } from "vitest";
import { assertOracleHasExpects, parseExpects, readExpects } from "../src/scenarios/assertions.ts";
import { ScenarioInputError } from "../src/scenarios/custom.ts";

const webText = { type: "web_text", matches: "订单已提交" };

describe("parseExpects", () => {
  it("keeps a well-formed assertion exactly as the schema wants it", () => {
    expect(parseExpects([webText])).toEqual([{ type: "web_text", matches: "订单已提交" }]);
  });

  it("treats the absent list as no assertions", () => {
    expect(parseExpects(undefined)).toEqual([]);
    expect(parseExpects([])).toEqual([]);
  });

  it("names the row and the field a reader has to fix", () => {
    expect(() => parseExpects([webText, { type: "element_text", by: { automationId: "txt_no" } }]))
      .toThrow("第 2 条断言（匹配正则）：不能为空");
  });

  it("rejects a pattern that is not a regular expression", () => {
    // A broken pattern used to load fine and then throw inside the run, minutes in.
    expect(() => parseExpects([{ type: "url_matches", matches: "/orders/(" }]))
      .toThrow("不是合法的正则表达式");
  });

  it("rejects a json assertion with nothing to compare against", () => {
    expect(() => parseExpects([{ type: "http_json", method: "GET", url: "/api/x", json_path: "$.total" }]))
      .toThrow("至少要填「等于 / 不小于 / 不大于 / 长度等于 / 存在」其中一项");
  });

  it("rejects a locator with no field at all", () => {
    expect(() => parseExpects([{ type: "element_absent", by: {} }]))
      .toThrow("至少要填 automationId / role / name / text 之一");
  });

  it("rejects an unknown assertion type instead of passing it through", () => {
    expect(() => parseExpects([{ type: "magic", matches: "x" }])).toThrow(ScenarioInputError);
  });

  it("refuses a list long enough to be a script", () => {
    expect(() => parseExpects(Array.from({ length: 51 }, () => webText))).toThrow("最多 50 条断言");
  });

  it("refuses a payload that is not a list", () => {
    expect(() => parseExpects({ type: "web_text", matches: "x" })).toThrow("断言必须是一个列表");
  });
});

describe("readExpects", () => {
  it("returns only the entries the schema accepts, so the editor never shows a broken row", () => {
    const parsed = readExpects([webText, { type: "nope" }, { type: "http_status", method: "GET", url: "/x", status: 200 }]);
    expect(parsed.map((item) => item.type)).toEqual(["web_text", "http_status"]);
  });

  it("survives a non-array value from a hand-edited file", () => {
    expect(readExpects("web_text: 订单已提交")).toEqual([]);
  });
});

describe("assertOracleHasExpects", () => {
  it("blocks a hard oracle with nothing to decide by", () => {
    expect(() => assertOracleHasExpects("hard", [])).toThrow("至少要留一条断言");
    expect(() => assertOracleHasExpects("both", [])).toThrow("至少要留一条断言");
  });

  it("allows a judge-only scenario without assertions", () => {
    expect(() => assertOracleHasExpects("goal_judge", [])).not.toThrow();
    expect(() => assertOracleHasExpects(undefined, [])).not.toThrow();
  });

  it("allows a hard oracle once one assertion exists", () => {
    expect(() => assertOracleHasExpects("hard", parseExpects([webText]))).not.toThrow();
  });
});
