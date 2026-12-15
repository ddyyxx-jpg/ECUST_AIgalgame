/**
 * G5a-3b：可复用的多点步骤显式回执 v3。
 *
 * 不绑定单个步骤；由可信 step profile 提供 step/target/requiredPoints/pointsAttr。
 * 回执保留版本、步骤、目标、结果、反馈、指纹、前序基点 p 与本轮新增点 a；
 * 不存原话、概率或模型输出。t3 的 v2 与旧 v1 读写路径保持不变。
 */
import { z } from "zod";
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import type {
  StepJudgeProfile, StepPrior, StepTransition,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import {
  VERIFY_RECEIPT_ATTR, VERIFY_RECEIPT_MAX, verifyKeyOf,
  type VerifyExpectation, type VerifyKey,
} from "./story-verify-receipt.ts";

export const VERIFY_RECEIPT_VERSION_V3 = 3;
export type StepVerifyResult = "complete" | "partial" | "unchanged" | "clarify" | "conflict";
export type StepVerifyFeedback = StepVerifyResult;

const HEX64 = /^[a-f0-9]{64}$/;
const POINT_ID = /^[A-Z]$/;
const POINT_SET = /^[A-Z]{0,8}$/;
const RECEIPT_STEP = z.string().trim().min(1).max(64);
const PointId = z.string().regex(POINT_ID);

const ReceiptBase = {
  v: z.literal(VERIFY_RECEIPT_VERSION_V3),
  k: z.string().regex(HEX64),
  s: z.string().regex(HEX64),
  fp: z.string().regex(HEX64),
  step: RECEIPT_STEP,
  target: RECEIPT_STEP,
  r: z.enum(["complete", "partial", "unchanged", "clarify", "conflict"]),
  fb: z.enum(["complete", "partial", "unchanged", "clarify", "conflict"]),
  /** 前序已取得点（规范排序，例如 ""、"A"、"AB"）。 */
  p: z.string().regex(POINT_SET),
  /** 本轮新增点（规范排序）。 */
  a: z.array(PointId).max(8),
};

const StepReceiptV3Schema = z.object(ReceiptBase).strict();
export type StepReceiptV3 = z.infer<typeof StepReceiptV3Schema>;

function canonicalSet(points: readonly string[]): string {
  return [...new Set(points)].sort().join("");
}

function validPointSet(value: string): boolean {
  return value === canonicalSet([...value]);
}

/** 结果/反馈/新增点必须自洽；前序点与新增点不能重叠。 */
function receiptSelfConsistent(receipt: StepReceiptV3): boolean {
  if (!validPointSet(receipt.p) || !validPointSet(receipt.a.join(""))) return false;
  if (receipt.fb !== receipt.r) return false;
  if (receipt.a.some((point) => receipt.p.includes(point))) return false;
  if (receipt.r === "partial") return receipt.a.length === 1;
  if (receipt.r === "complete") return receipt.a.length >= 1;
  return receipt.a.length === 0;
}

export function encodeVerifyReceiptV3(receipt: StepReceiptV3): string {
  const raw = JSON.stringify(receipt);
  if (raw.length > VERIFY_RECEIPT_MAX) throw new Error(`核对回执超过 ${VERIFY_RECEIPT_MAX} 字符`);
  return raw;
}

export function decodeVerifyReceiptV3(
  raw: unknown,
): { ok: true; receipt: StepReceiptV3 } | { ok: false } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > VERIFY_RECEIPT_MAX) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  const result = StepReceiptV3Schema.safeParse(parsed);
  if (!result.success || !receiptSelfConsistent(result.data)) return { ok: false };
  return { ok: true, receipt: result.data };
}

export interface StepReceiptV3Proposal {
  key: VerifyKey;
  value: string;
  receipt: StepReceiptV3;
  proposal: Proposal;
}

/** 只允许由 profile、期望步骤/目标与前序/转移派生；调用方不能传自由文本。 */
export function verifyReceiptV3Proposal(
  profile: StepJudgeProfile,
  expectation: VerifyExpectation,
  prior: StepPrior,
  transition: StepTransition,
): StepReceiptV3Proposal {
  if (profile.receiptKind !== "v3") {
    throw new Error(`步骤 ${profile.stepId} 不使用 v3 回执`);
  }
  if (!profile.pointsAttr) throw new Error(`步骤 ${profile.stepId} 缺少私有进度键映射`);
  if (expectation.step !== profile.stepId) throw new Error(`回执 v3 只用于 ${profile.stepId}`);
  if (!profile.targetId || expectation.target !== profile.targetId) {
    throw new Error("回执 v3 的目标必须是当前步骤的剧本指定对象");
  }
  const added = [...new Set(transition.added)].sort();
  if (added.length !== transition.added.length) throw new Error("回执新增点不能重复");
  if (transition.result === "partial" && added.length !== 1) throw new Error("partial 回执必须恰好新增一个点");
  if (transition.result === "complete" && added.length === 0) throw new Error("complete 回执必须新增至少一个点");
  if ((transition.result === "unchanged" || transition.result === "clarify" || transition.result === "conflict")
    && added.length > 0) {
    throw new Error("非推进结果不能新增点");
  }
  const key = verifyKeyOf(expectation);
  const r = transition.result;
  const receipt: StepReceiptV3 = {
    v: VERIFY_RECEIPT_VERSION_V3,
    k: key.digest,
    s: key.scope,
    fp: key.fingerprint,
    step: profile.stepId,
    target: profile.targetId,
    r,
    fb: r,
    p: prior,
    a: added,
  };
  const encoded = decodeVerifyReceiptV3(JSON.stringify(receipt));
  if (!encoded.ok) throw new Error("生成的 v3 回执无法通过自校验");
  const value = encodeVerifyReceiptV3(receipt);
  return {
    key,
    value,
    receipt,
    proposal: {
      op: "attr.set",
      args: { entityId: expectation.playerId, key: VERIFY_RECEIPT_ATTR, value },
      by: "story.verify",
      reason: "核对回执 v3",
    },
  };
}
