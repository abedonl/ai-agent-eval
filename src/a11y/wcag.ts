/**
 * WCAG 2.2 A/AA criteria and what automation can actually say about them.
 *
 * The whole point of this file is to make "no violations found" impossible to read as
 * "accessible". axe runs ~70 rules; WCAG 2.2 A/AA has 55 success criteria, and many of them
 * (media alternatives, focus order, error prevention) have no automated test at all. Reporting
 * `automated_share` next to the violation count is the only way to keep that honest.
 *
 * The list is static reference data, not derived from axe: if it were derived, a rule being
 * removed upstream would silently shrink the denominator and make coverage look better.
 */

export type WcagLevel = "A" | "AA";

export interface WcagCriterion {
  id: string;
  level: WcagLevel;
  title: string;
}

/** WCAG 2.2 Level A (31 criteria). */
export const WCAG22_A: WcagCriterion[] = [
  { id: "1.1.1", level: "A", title: "非文本内容" },
  { id: "1.2.1", level: "A", title: "纯音频与纯视频（预录）" },
  { id: "1.2.2", level: "A", title: "字幕（预录）" },
  { id: "1.2.3", level: "A", title: "音频描述或媒体替代（预录）" },
  { id: "1.3.1", level: "A", title: "信息与关系" },
  { id: "1.3.2", level: "A", title: "有意义的顺序" },
  { id: "1.3.3", level: "A", title: "感官特性" },
  { id: "1.4.1", level: "A", title: "色彩运用" },
  { id: "1.4.2", level: "A", title: "音频控制" },
  { id: "2.1.1", level: "A", title: "键盘" },
  { id: "2.1.2", level: "A", title: "无键盘陷阱" },
  { id: "2.1.4", level: "A", title: "字符快捷键" },
  { id: "2.2.1", level: "A", title: "可调整时间" },
  { id: "2.2.2", level: "A", title: "暂停、停止、隐藏" },
  { id: "2.3.1", level: "A", title: "三次闪烁或低于阈值" },
  { id: "2.4.1", level: "A", title: "绕过区块" },
  { id: "2.4.2", level: "A", title: "页面标题" },
  { id: "2.4.3", level: "A", title: "焦点顺序" },
  { id: "2.4.4", level: "A", title: "链接目的（语境中）" },
  { id: "2.5.1", level: "A", title: "指针手势" },
  { id: "2.5.2", level: "A", title: "指针取消" },
  { id: "2.5.3", level: "A", title: "名称中包含标签" },
  { id: "2.5.4", level: "A", title: "动作激活" },
  { id: "3.1.1", level: "A", title: "页面语言" },
  { id: "3.2.1", level: "A", title: "获得焦点时" },
  { id: "3.2.2", level: "A", title: "输入时" },
  { id: "3.2.6", level: "A", title: "一致的帮助" },
  { id: "3.3.1", level: "A", title: "错误识别" },
  { id: "3.3.2", level: "A", title: "标签或说明" },
  { id: "3.3.7", level: "A", title: "冗余输入" },
  { id: "4.1.2", level: "A", title: "名称、角色、值" },
];

/** WCAG 2.2 Level AA (24 criteria). */
export const WCAG22_AA: WcagCriterion[] = [
  { id: "1.2.4", level: "AA", title: "字幕（实时）" },
  { id: "1.2.5", level: "AA", title: "音频描述（预录）" },
  { id: "1.3.4", level: "AA", title: "方向" },
  { id: "1.3.5", level: "AA", title: "识别输入目的" },
  { id: "1.4.3", level: "AA", title: "对比度（最低）" },
  { id: "1.4.4", level: "AA", title: "调整文本大小" },
  { id: "1.4.5", level: "AA", title: "文本图像" },
  { id: "1.4.10", level: "AA", title: "回流" },
  { id: "1.4.11", level: "AA", title: "非文本对比度" },
  { id: "1.4.12", level: "AA", title: "文本间距" },
  { id: "1.4.13", level: "AA", title: "内容悬停或聚焦" },
  { id: "2.4.5", level: "AA", title: "多种方式" },
  { id: "2.4.6", level: "AA", title: "标题和标签" },
  { id: "2.4.7", level: "AA", title: "焦点可见" },
  { id: "2.4.11", level: "AA", title: "焦点不被遮挡（最低）" },
  { id: "2.5.7", level: "AA", title: "拖动操作" },
  { id: "2.5.8", level: "AA", title: "目标尺寸（最低）" },
  { id: "3.1.2", level: "AA", title: "部分语言" },
  { id: "3.2.3", level: "AA", title: "一致的导航" },
  { id: "3.2.4", level: "AA", title: "一致的识别" },
  { id: "3.3.3", level: "AA", title: "错误建议" },
  { id: "3.3.4", level: "AA", title: "错误预防（法律、财务、数据）" },
  { id: "3.3.8", level: "AA", title: "可访问认证（最低）" },
  { id: "4.1.3", level: "AA", title: "状态消息" },
];

export const WCAG22_A_AA: WcagCriterion[] = [...WCAG22_A, ...WCAG22_AA];

/**
 * axe adds scope tags (`wcag2aa` = "this rule is part of WCAG 2.2 AA") next to criterion tags
 * (`wcag143` = 1.4.3). Only the latter map to a success criterion.
 */
const SCOPE_TAGS = new Set([
  "wcag2a", "wcag2aa", "wcag2aaa",
  "wcag21a", "wcag21aa", "wcag21aaa",
  "wcag22a", "wcag22aa", "wcag22aaa",
]);

/**
 * `wcag1410` → `1.4.10`, `wcag2411` → `2.4.11`, `wcag111` → `1.1.1`.
 *
 * The criterion number is not fixed-width, so it cannot be parsed by slicing: the principle and
 * guideline are one digit each, everything after is the criterion.
 */
export function criterionFromTag(tag: string): string | null {
  if (SCOPE_TAGS.has(tag)) return null;
  const match = /^wcag(\d)(\d)(\d+)$/.exec(tag);
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}`;
}

export function criteriaFromRuleTags(tags: string[]): string[] {
  const found = new Set<string>();
  for (const tag of tags) {
    const criterion = criterionFromTag(tag);
    if (criterion) found.add(criterion);
  }
  return [...found].sort(compareCriteria);
}

export function compareCriteria(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  }
  return 0;
}

export interface WcagCoverage {
  /** Criteria in WCAG 2.2 A/AA — the denominator, always 55. */
  criteria_total: number;
  /** Criteria that at least one executed rule is tagged with. */
  automated: number;
  /** Criteria with no executed rule: pass/fail is unknown, a human has to look. */
  manual: number;
  /** `automated / criteria_total`, rounded to 3 decimals. Never presented as a quality score. */
  automated_share: number;
  /** Covered criterion ids, for the record. */
  automated_ids: string[];
  /** The list a reviewer has to work through by hand, with levels and titles. */
  manual_list: WcagCriterion[];
  /** Set when the scan was narrowed, so a low number is not read as a bad page. */
  note?: string;
}

/**
 * Which criteria this particular rule set actually touches.
 *
 * A criterion is "automated" if any executed rule claims it — not if any rule *fully* covers
 * it. That is why `manual_list` still matters even for covered criteria: axe's 1.4.3 rule
 * checks contrast for text it can compute, and gives up on images and gradients, which shows up
 * as `incomplete` rather than a pass.
 */
export function wcagCoverage(ruleTags: string[][]): WcagCoverage {
  const coveredIds = new Set<string>();
  for (const tags of ruleTags) {
    for (const id of criteriaFromRuleTags(tags)) coveredIds.add(id);
  }
  const automatedIds: string[] = [];
  const manualList: WcagCriterion[] = [];
  for (const criterion of WCAG22_A_AA) {
    if (coveredIds.has(criterion.id)) automatedIds.push(criterion.id);
    else manualList.push(criterion);
  }
  const total = WCAG22_A_AA.length;
  return {
    criteria_total: total,
    automated: automatedIds.length,
    manual: manualList.length,
    automated_share: Math.round((automatedIds.length / total) * 1000) / 1000,
    automated_ids: automatedIds,
    manual_list: manualList,
  };
}

/**
 * Per-run variant: coverage computed from the rules axe reported *for this run*, plus a hint
 * when the scan was narrowed (`include`/`exclude`) so a small number is not read as a bad page.
 */
export function coverageForRun(ruleTags: string[][], note?: string): WcagCoverage {
  const coverage = wcagCoverage(ruleTags);
  return note ? { ...coverage, note } : coverage;
}
