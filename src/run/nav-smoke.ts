import type { ObservedChange } from "../oracle/judge.ts";
import { routeOf } from "../util/route.ts";

export interface NavigationSmokeInput {
  startUrl: string;
  finalUrl: string;
  routeChanges: number;
  observedChanges: ObservedChange[];
  timedOut: boolean;
  budgetExceeded?: string;
  browserLaunchErrors: number;
}

export interface NavigationSmokeVerdict {
  achieved: boolean;
  reasons: string[];
  evidence: string[];
}

/**
 * Deterministic verdict for discover navigation-smoke tasks: did the action move the page
 * (route or content) without the run being blocked? Answers in 0ms instead of a multi-minute
 * judge round-trip; functional (happy_path) tasks still go to the judge model.
 */
export function deriveNavigationSmokeVerdict(input: NavigationSmokeInput): NavigationSmokeVerdict {
  const startRoute = routeOf(input.startUrl);
  const endRoute = routeOf(input.finalUrl);
  const moved = Boolean(endRoute && startRoute !== endRoute) || input.routeChanges > 0;
  const changed = input.observedChanges.some((change) =>
    Boolean(change.url_before && change.url_after && change.url_before !== change.url_after)
    || (change.text_after !== undefined && change.text_before !== undefined && change.text_after !== change.text_before));
  const blocked = input.timedOut || Boolean(input.budgetExceeded) || input.browserLaunchErrors > 0;
  const achieved = (moved || changed) && !blocked;
  return {
    achieved,
    reasons: [
      achieved
        ? moved
          ? `确定性导航判定：路由从 ${startRoute} 变为 ${endRoute}，无超时/工具阻塞`
          : "确定性导航判定：交互后页面内容发生变化，无超时/工具阻塞"
        : blocked
          ? `确定性导航判定：运行被阻断（${input.budgetExceeded ?? (input.timedOut ? "max_minutes" : "浏览器启动失败")}）`
          : "确定性导航判定：页面路由和内容均未发生变化",
    ],
    evidence: [`start_url=${input.startUrl}`, `final_url=${input.finalUrl}`],
  };
}
