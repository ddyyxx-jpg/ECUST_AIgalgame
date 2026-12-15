/**
 * G5a-3b 单元：多点严格解码、平局/阈值转移与 v3 回执形状。
 */
import { describe, expect, it } from "vitest";
import {
  decodeMultiPointAnswers, transitionMultiPoint,
} from "../../../content/story/closed-stacks/closed-stacks-step-multipoint.ts";
import { T9_BAD_PACKS, T9_COMPLETE } from "./closed-stacks-g5a3b.fixture.ts";
import {
  decodeVerifyReceiptV3, encodeVerifyReceiptV3, type StepReceiptV3,
} from "./story-verify-receipt-v3.ts";

const VALID_RECEIPT: StepReceiptV3 = {
  v: 3, k: "a".repeat(64), s: "b".repeat(64), fp: "c".repeat(64),
  step: "t9", target: "npc_closed_zhou", r: "partial", fb: "partial", p: "", a: ["A"],
};

describe("G5a-3b 多点严格解码与转移", () => {
  it("全部坏包 invalid_response；合法包保留 choice/probabilities，不把 confidence 當替代", () => {
    for (const [label, pack] of T9_BAD_PACKS) {
      expect(decodeMultiPointAnswers(pack), label).toMatchObject({ ok: false, code: "invalid_response" });
    }
    const decoded = decodeMultiPointAnswers({
      ...T9_COMPLETE,
      A: { type: "choice", choice: "hit", probabilities: { hit: 0.8, miss: 0.2 }, confidence: 0.1 },
    });
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.answers.A).toEqual({ choice: "hit", probabilities: { hit: 0.8, miss: 0.2 } });
  });

  it("X 平局/低于阈值 → clarify 保留旧点；A/B 平局不算 hit；重复命中不增长", () => {
    const tie = (options: readonly [string, string], choice: string, p0: number, p1: number) => ({
      type: "choice" as const, choice, probabilities: { [options[0]]: p0, [options[1]]: p1 },
    });
    const base = {
      A: tie(["hit", "miss"], "miss", 0, 1),
      B: tie(["hit", "miss"], "miss", 0, 1),
      X: tie(["conflict", "none"], "none", 0, 1),
    };
    expect(transitionMultiPoint("A", {
      ...base, A: tie(["hit", "miss"], "hit", 1, 0),
    })).toEqual({ result: "unchanged", points: "A", added: [], hitThisRound: "" });
    expect(transitionMultiPoint("A", {
      ...base, X: tie(["conflict", "none"], "none", 0.5, 0.5),
    })).toEqual({ result: "clarify", points: "A", added: [], hitThisRound: "" });
    expect(transitionMultiPoint("", {
      ...base, A: tie(["hit", "miss"], "miss", 0.6, 0.4),
    })).toEqual({ result: "clarify", points: "", added: [], hitThisRound: "" });
    expect(transitionMultiPoint("", {
      ...base,
      A: tie(["hit", "miss"], "hit", 0.75, 0.25),
      B: tie(["hit", "miss"], "hit", 0.75, 0.25),
    })).toEqual({ result: "complete", points: "", added: ["A", "B"], hitThisRound: "AB" });
  });
});

describe("G5a-3b typed v3 回执形状", () => {
  it("合法 partial/complete/unchanged 可编解码；不自洽或篡改形状拒绝", () => {
    const encoded = encodeVerifyReceiptV3(VALID_RECEIPT);
    const decoded = decodeVerifyReceiptV3(encoded);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.receipt).toEqual(VALID_RECEIPT);
    const base = VALID_RECEIPT;
    const bad: unknown[] = [
      { ...base, v: 2 },
      { ...base, extra: 1 },
      { ...base, p: "BA" },
      { ...base, a: [] },
      { ...base, a: ["A", "B"] },
      { ...base, fb: "unchanged" },
      { ...base, p: "A", a: ["A"] },
      { ...base, r: "complete", fb: "complete", p: "A", a: [] },
      { ...base, r: "unchanged", fb: "unchanged", p: "A", a: ["A"] },
      { ...base, k: "not-hex" },
      { ...base, a: ["a"] },
      "not-json",
      "",
    ];
    for (const value of bad) {
      expect(decodeVerifyReceiptV3(typeof value === "string" ? value : JSON.stringify(value)).ok).toBe(false);
    }
    expect(decodeVerifyReceiptV3(encodeVerifyReceiptV3({ ...base, r: "complete", fb: "complete", p: "A", a: ["B"] })).ok).toBe(true);
    expect(decodeVerifyReceiptV3(encodeVerifyReceiptV3({ ...base, r: "unchanged", fb: "unchanged", p: "A", a: [] })).ok).toBe(true);
  });
});
