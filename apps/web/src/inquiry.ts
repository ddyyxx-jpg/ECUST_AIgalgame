import type { Investigation } from "./story-api.ts";
import type { UtteranceDraft } from "./conversation-api.ts";

interface Inquiry {
  step: string;
  target: string;
  lines: string[];
  text: string;
}

/** 只聚合同一调查步骤、同一对象的已提交公开定向原话。 */
export function nextInquiry(
  view: Pick<Investigation, "step" | "verify">,
  draft: UtteranceDraft,
  previous?: Inquiry,
): Inquiry | undefined {
  const { target, mode } = draft;
  const content = draft.content?.trim();
  if (mode !== "addressed" || !target || !content || content.length > 1000 ||
      !view.verify?.ready || view.verify.target !== target) return;
  const lines = previous?.step === view.step && previous.target === target
    ? previous.lines.slice(-2) : [];
  lines.push(content);
  while (lines.join("\n").length > 1000) lines.shift();
  return { step: view.step, target, lines, text: lines.join("\n") };
}

export interface VerifyAttempt {
  key: string;
  id: string;
}

/**
 * 核对请求失败后重试时复用同一请求 ID：服务端按 ID 命中已完成判定就直接恢复，
 * 不会重复调判定；步骤/对象/文本变了才换新 ID（避免相同 ID 不同输入被判冲突）。
 */
export function verifyAttempt(
  previous: VerifyAttempt | undefined,
  key: string,
  makeId: () => string,
): VerifyAttempt {
  return previous?.key === key ? previous : { key, id: makeId() };
}
