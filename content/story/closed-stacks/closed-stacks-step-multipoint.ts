/**
 * G5a-3b：可复用的两点步骤判定原语（A/B 两个方向 + 冲突题 X）。
 *
 * 只做严格解码与纯集合转移，不读 WorldState、不写库、不碰 t3 已冻结的
 * support 语义。题目文本由调用方传入；阈值沿用 t3 的 A/B .70、X .50，
 * 平局/低置信由 optionState 归为未决，未决不推进也不清旧点。
 */
import { optionState, type V4Answer } from "./closed-stacks-t3-v4.ts";

export type MultiPointId = "A" | "B";
export type MultiPointPrior = "" | MultiPointId;
export type MultiPointKey = "A" | "B" | "X";
export type MultiPointResult = "unchanged" | "partial" | "complete" | "clarify" | "conflict";

export const MULTIPOINT_AB_OPTIONS = Object.freeze(["hit", "miss"] as const);
export const MULTIPOINT_X_OPTIONS = Object.freeze(["conflict", "none"] as const);
export const MULTIPOINT_QUESTION_KEYS = Object.freeze(["A", "B", "X"] as const);
export const MULTIPOINT_CALIBRATION = Object.freeze({ pointThreshold: 0.7, xThreshold: 0.5 });

export type MultiPointAnswers = Record<MultiPointKey, V4Answer>;

export type MultiPointDecode =
  | { ok: true; answers: MultiPointAnswers }
  | { ok: false; code: "invalid_response"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeAnswer(raw: unknown, options: readonly string[]): V4Answer | string {
  if (!isRecord(raw)) return "answer is not an object";
  if (raw.type !== undefined && raw.type !== "choice") return "type must be choice";
  if (typeof raw.choice !== "string" || !options.includes(raw.choice)) return "bad choice";
  if (!isRecord(raw.probabilities)) return "probabilities missing";
  const keys = Object.keys(raw.probabilities).sort();
  if (keys.join(",") !== [...options].sort().join(",")) return "probabilities must have exactly the options";
  const probs: Record<string, number> = {};
  for (const option of options) {
    const value = raw.probabilities[option];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) return "bad probability";
    probs[option] = value;
  }
  const sum = options.reduce((acc, option) => acc + probs[option]!, 0);
  const tolerance = options.length * 0.005 + 1e-6;
  if (Math.abs(sum - 1) > tolerance) return "probability sum is not a distribution";
  const max = Math.max(...options.map((option) => probs[option]!));
  if (probs[raw.choice]! !== max) return "choice is not the maximum option";
  if (raw.confidence !== undefined &&
      (typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence) ||
       raw.confidence < 0 || raw.confidence > 1)) {
    return "bad confidence";
  }
  return { choice: raw.choice, probabilities: probs };
}

/** 严格解码：恰好 A/B/X；每题选项/分布/最大项/confidence 全校验，坏包统一 invalid_response。 */
export function decodeMultiPointAnswers(raw: unknown): MultiPointDecode {
  if (!isRecord(raw)) return { ok: false, code: "invalid_response", message: "answers is not an object" };
  if (Object.keys(raw).sort().join(",") !== [...MULTIPOINT_QUESTION_KEYS].sort().join(",")) {
    return { ok: false, code: "invalid_response", message: "answers must have exactly A, B, X" };
  }
  const out: Partial<MultiPointAnswers> = {};
  for (const key of MULTIPOINT_QUESTION_KEYS) {
    const options = key === "X" ? MULTIPOINT_X_OPTIONS : MULTIPOINT_AB_OPTIONS;
    const answer = decodeAnswer(raw[key], options);
    if (typeof answer === "string") {
      return { ok: false, code: "invalid_response", message: `${key}: ${answer}` };
    }
    out[key] = answer;
  }
  return { ok: true, answers: out as MultiPointAnswers };
}

export interface MultiPointTransition {
  result: MultiPointResult;
  /** 合齐清空；其余结果保留原点。 */
  points: MultiPointPrior;
  /** 本轮新增（已去掉 prior），按字母排序。 */
  added: MultiPointId[];
  hitThisRound: "" | "A" | "B" | "AB";
}

export interface MultiPointCalibration {
  pointThreshold: number;
  xThreshold: number;
}

/**
 * X 全局优先：conflict/未决都不抹旧点；A/B 命中才累计，重复不增长；
 * 两个方向合齐即 complete 并清空点；无增长时未决才 clarify，否则 unchanged。
 */
export function transitionMultiPoint(
  prior: MultiPointPrior,
  answers: MultiPointAnswers,
  calibration: MultiPointCalibration = MULTIPOINT_CALIBRATION,
): MultiPointTransition {
  if (prior !== "" && prior !== "A" && prior !== "B") throw new Error("bad prior");
  const x = optionState(answers.X, MULTIPOINT_X_OPTIONS, calibration.xThreshold);
  if (x === "conflict") return { result: "conflict", points: prior, added: [], hitThisRound: "" };
  if (x === "undecided") return { result: "clarify", points: prior, added: [], hitThisRound: "" };
  const a = optionState(answers.A, MULTIPOINT_AB_OPTIONS, calibration.pointThreshold);
  const b = optionState(answers.B, MULTIPOINT_AB_OPTIONS, calibration.pointThreshold);
  const got = new Set<MultiPointId>(prior ? [prior] : []);
  if (a === "hit") got.add("A");
  if (b === "hit") got.add("B");
  const grew = got.size > (prior ? 1 : 0);
  if (!grew) {
    return {
      result: a === "undecided" || b === "undecided" ? "clarify" : "unchanged",
      points: prior,
      added: [],
      hitThisRound: "",
    };
  }
  const added = [...got].filter((point) => !prior.includes(point)).sort() as MultiPointId[];
  const complete = got.size >= 2;
  return {
    result: complete ? "complete" : "partial",
    points: complete ? "" : got.has("A") ? "A" : "B",
    added,
    hitThisRound: added.join("") as "" | "A" | "B" | "AB",
  };
}
