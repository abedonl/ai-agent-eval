import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import {
  FEEDBACK_LIMITS,
  MAX_FEEDBACK_PER_RUN,
  normalizeFeedback,
  type FeedbackKind,
  type FeedbackSeverity,
} from "./schema.ts";

/**
 * `note_feedback` is the agent's own voice during a run: "this step felt wrong" or
 * "this feature does not exist". The write goes to PI_EVAL_FEEDBACK_FILE, which the harness
 * points at <run dir>/feedback.jsonl, so a note survives even if the run later crashes.
 */

const KIND_LABEL: Record<FeedbackKind, string> = { friction: "体验摩擦", feature: "功能缺失" };

function stringEnum<const T extends readonly string[]>(values: T, description: string) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

/** Notes are written one at a time; concurrent appends on Windows would interleave. */
let writeChain: Promise<void> = Promise.resolve();
let dirReady = false;

async function appendRecord(file: string, record: unknown): Promise<void> {
  writeChain = writeChain
    .then(async () => {
      if (!dirReady) {
        await mkdir(path.dirname(file), { recursive: true });
        dirReady = true;
      }
      await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
    })
    .catch((error: unknown) => {
      // A lost note must be visible; it must not abort the task.
      console.error(`feedback write failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  await writeChain;
}

function envNumber(name: string): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : 0;
}

interface ToolReply {
  content: Array<{ type: "text"; text: string }>;
  details: {
    feedback_id?: string;
    kind?: FeedbackKind;
    severity?: FeedbackSeverity;
    count: number;
    step?: number;
    duplicate?: boolean;
    capped?: boolean;
  };
  isError?: boolean;
}

function reply(text: string, details: ToolReply["details"], isError = false): ToolReply {
  return { content: [{ type: "text", text }], details, isError };
}

export default function feedbackExtension(pi: ExtensionAPI): void {
  const seen = new Set<string>();
  let written = 0;

  pi.registerTool({
    name: "note_feedback",
    label: "Note product feedback",
    description:
      "记录你在操作过程中真实感到的体验问题或缺失功能。kind=friction：当前操作让你难受（入口难找、步骤太多、没有反馈、要重复填写、报错看不懂、等待过久）；kind=feature：你希望有但系统没有的功能。一次记一条，summary 用一句话说清，detail 写当时在做什么，suggestion 写你期望的样子。只记录真实遇到的，不要编造；记录完继续完成任务。",
    promptSnippet: "记录体验摩擦或缺失功能（不影响任务成败）",
    promptGuidelines: [
      "遇到真实的体验问题时用 note_feedback 记录：它只进入需求池，不会改变任务判定，也不能代替完成任务。",
    ],
    parameters: Type.Object({
      kind: stringEnum(["friction", "feature"] as const, "friction=当前操作不舒服；feature=想要但缺失的功能"),
      summary: Type.String({
        maxLength: FEEDBACK_LIMITS.summary,
        description: "一句话描述问题或需求，例如「提交后没有任何成功提示」",
      }),
      detail: Type.Optional(Type.String({
        maxLength: FEEDBACK_LIMITS.detail,
        description: "当时在做什么、发生了什么，越具体越有用",
      })),
      suggestion: Type.Optional(Type.String({
        maxLength: FEEDBACK_LIMITS.suggestion,
        description: "你期望的样子，例如「提交后显示订单号和成功提示」",
      })),
      where: Type.Optional(Type.String({
        maxLength: FEEDBACK_LIMITS.where,
        description: "界面/页面/字段名，便于定位",
      })),
      severity: Type.Optional(stringEnum(["blocker", "major", "minor"] as const, "这个问题对你完成任务的阻碍程度，默认 major")),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_id, params): Promise<ToolReply> {
      let record;
      try {
        record = normalizeFeedback(
          {
            kind: params.kind as FeedbackKind,
            summary: params.summary,
            detail: params.detail,
            suggestion: params.suggestion,
            where: params.where,
            severity: params.severity as FeedbackSeverity | undefined,
          },
          {
            app: process.env.PI_EVAL_APP,
            scenario_id: process.env.PI_EVAL_SCENARIO,
            persona_id: process.env.PI_EVAL_PERSONA,
            step: envNumber("PI_EVAL_STEP"),
            surface: process.env.PI_EVAL_SURFACE,
          },
        );
      } catch (error) {
        return reply(`反馈未记录：${error instanceof Error ? error.message : String(error)}`, { count: written }, true);
      }

      if (seen.has(record.feedback_id)) {
        return reply(`这条已经记过了（${record.summary}），不用重复记录；继续完成任务。`, {
          feedback_id: record.feedback_id,
          duplicate: true,
          count: written,
        });
      }
      if (written >= MAX_FEEDBACK_PER_RUN) {
        return reply(`本轮已记录 ${written} 条，达到上限；请继续完成任务。`, {
          feedback_id: record.feedback_id,
          capped: true,
          count: written,
        });
      }

      seen.add(record.feedback_id);
      written += 1;
      const file = process.env.PI_EVAL_FEEDBACK_FILE;
      if (file) await appendRecord(file, record);

      return reply(
        `已记录第 ${written} 条需求（${KIND_LABEL[record.kind]} · ${record.severity}）：${record.summary}。这条只进入需求池，不影响任务判定，请继续完成任务。`,
        {
          feedback_id: record.feedback_id,
          kind: record.kind,
          severity: record.severity,
          count: written,
          step: record.step,
        },
      );
    },
  });
}

/** Kept for tests: reset the in-module write chain between cases. */
export function resetFeedbackWriter(): void {
  writeChain = Promise.resolve();
  dirReady = false;
}
