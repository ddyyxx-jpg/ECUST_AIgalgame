import type { Investigation } from "./story-api.ts";
import type { UtteranceDraft } from "./conversation-api.ts";

/** 一句话 + 它的稳定标识（服务端 utteranceId；不由正文派生，正文会被脱敏）。 */
export interface InquiryLine {
  id: string;
  text: string;
}

interface Inquiry {
  step: string;
  target: string;
  lines: InquiryLine[];
  text: string;
}

/**
 * 只聚合同一调查步骤、同一对象的已提交公开定向原话。
 *
 * P1-3：用稳定 ID 而不是正文去重——同一句连发两次是两次发言（都要算），
 * 而断流重试回放的同一句只算一次（否则同请求 ID 会因输入变化被判冲突）。
 */
export function nextInquiry(
  view: Pick<Investigation, "step" | "verify">,
  draft: UtteranceDraft,
  previous?: Inquiry,
  utteranceId?: string,
): Inquiry | undefined {
  const { target, mode } = draft;
  const content = draft.content?.trim();
  if (mode !== "addressed" || !target || !content || content.length > 1000 ||
      !view.verify?.ready || view.verify.target !== target) return;
  const sameScope = previous?.step === view.step && previous.target === target;
  const id = utteranceId ?? `text\u0000${content}`;
  // 同一句的重放：结论不变，也不追加（保持请求 ID 与输入一一对应）。
  if (sameScope && previous!.lines.some((line) => line.id === id)) return previous;
  const lines = sameScope ? previous!.lines.slice(-2) : [];
  lines.push({ id, text: content });
  while (lines.map((line) => line.text).join("\n").length > 1000) lines.shift();
  return { step: view.step, target, lines, text: lines.map((line) => line.text).join("\n") };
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
