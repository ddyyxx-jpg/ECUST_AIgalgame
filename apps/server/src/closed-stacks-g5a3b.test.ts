/**
 * G5a-3b：t9 陆廷两点累积、typed v3 回执与自动/显式真实链路。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, events, get, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T12_ACCEPT, T3_COMPLETE, expectOk, installJudge, installModel,
} from "./closed-stacks-g5a2.fixture.ts";
import {
  T9_COMPLETE, T9_PARTIAL_A, T9_PARTIAL_B, T9_POINTS_ATTR, T9_TESTIMONY,
  T9_TEXT_A, T9_TEXT_AB, T9_TEXT_B, T9_VERIFY_RECEIPT_ATTR, T9_UNCHANGED,
  ZHOU, chat9, reachT9,
} from "./closed-stacks-g5a3b.fixture.ts";
import { decodeVerifyReceiptV3 } from "./story-verify-receipt-v3.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

function judgeSwitch(nextT9: () => unknown) {
  return (_state: Record<string, unknown>, questions: Record<string, unknown>) => {
    const keys = Object.keys(questions).sort().join(",");
    if (keys === "A,B,X") return nextT9();
    if (keys === "A,B,X,support") return T3_COMPLETE;
    if (Object.prototype.hasOwnProperty.call(questions, "verdict")) return T12_ACCEPT;
    return T3_COMPLETE;
  };
}

function receiptOf(list: readonly Envelope[]) {
  const receipt = [...list].reverse().find((event) => event.type === "attr.changed" &&
    (event.payload as { key?: string }).key === T9_VERIFY_RECEIPT_ATTR);
  return receipt ? (receipt.payload as { to: string }).to : undefined;
}

describe("G5a-3b t9 显式两点累积", () => {
  it("A partial→重复 unchanged→B complete：v3 回执、清点、证词与记忆一次落库；重放/改文/GET", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-explicit-ab-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_A;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const calls0 = judge.calls();

    const a = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "g5a3b-a" });
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toMatchObject({ ok: true, accepted: false, result: "partial" });
    expect(judge.calls()).toBe(calls0 + 1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    expect(String(state.entities[f.actorId]!.attrs.story_testimony ?? "")).not.toContain("ts_zhou_timeline");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_director_timeline");
    let decoded = decodeVerifyReceiptV3(receiptOf(await events(f))!);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.receipt).toMatchObject({ v: 3, step: "t9", target: ZHOU, r: "partial", fb: "partial", p: "", a: ["A"] });
    }

    answer = T9_UNCHANGED;
    const repeat = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "g5a3b-a-repeat" });
    expect(repeat.statusCode, repeat.body).toBe(200);
    expect(repeat.json()).toMatchObject({ ok: true, accepted: false, result: "unchanged" });
    expect(judge.calls()).toBe(calls0 + 2);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    decoded = decodeVerifyReceiptV3(receiptOf(await events(f))!);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.receipt).toMatchObject({ r: "unchanged", p: "A", a: [] });

    answer = T9_PARTIAL_B;
    const b = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_B, clientTurnId: "g5a3b-b" });
    expect(b.statusCode, b.body).toBe(200);
    expect(b.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
    expect(judge.calls()).toBe(calls0 + 3);
    const bFacts = b.json().facts as string[];
    expect(bFacts).toContain(T9_TESTIMONY);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_testimony ?? "")).toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_director_timeline");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toContain("ts_zhou_timeline");
    expect(String(state.entities[ZHOU]!.attrs.story_known_evidence ?? "")).toContain("ev_guard_sighting");
    decoded = decodeVerifyReceiptV3(receiptOf(await events(f))!);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) expect(decoded.receipt).toMatchObject({ r: "complete", p: "A", a: ["B"] });
    const afterComplete = await events(f);
    const callsAfter = judge.calls();
    const replay = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_B, clientTurnId: "g5a3b-b" });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json()).toMatchObject({ ok: true, accepted: true, result: "complete", replay: true });
    expect(judge.calls()).toBe(callsAfter);
    expect((await events(f)).length).toBe(afterComplete.length);
    const changed = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_AB, clientTurnId: "g5a3b-b" });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(judge.calls()).toBe(callsAfter);
    const story = await get(f, `${f.path}/story`);
    expect(story.statusCode, story.body).toBe(200);
    expect(story.json().investigation.step).toBe("t10");
  }, 90_000);

  it("B→A 与同句 AB 同样合齐；clarify/conflict 保旧点；目标绑定校验", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-explicit-order-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_B;
    installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const b = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_B, clientTurnId: "b-first" });
    expect(b.json()).toMatchObject({ ok: true, result: "partial" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("B");
    answer = { ...T9_UNCHANGED, A: T9_COMPLETE.A, B: T9_UNCHANGED.B };
    const a = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "a-second" });
    expect(a.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t10");

    // 新房间：同句 AB 一次完成；先给 partial 再冲突/澄清不抹旧点。
    await closeAndRemove(f, dataDir);
    f = undefined;
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-explicit-ab-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    answer = T9_PARTIAL_A;
    installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const p = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "partial" });
    expect(p.json()).toMatchObject({ ok: true, result: "partial" });
    answer = { ...T9_UNCHANGED, A: T9_UNCHANGED.A, B: T9_UNCHANGED.B, X: { type: "choice", choice: "conflict", probabilities: { conflict: 1, none: 0 } } };
    const conflict = await verify(f, { step: "t9", target: ZHOU, text: "你整晚没出过学校，不是吗？", clientTurnId: "conflict" });
    expect(conflict.json()).toMatchObject({ ok: true, accepted: false, result: "conflict" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    answer = T9_COMPLETE;
    const ab = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_AB, clientTurnId: "ab" });
    expect(ab.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t10");
  }, 120_000);
});

describe("G5a-3b t9 自动/显式共享", () => {
  it("t9 自动 A partial→B complete：真实逐字交付/许可/模型上下文/事件增量", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-auto-ab-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_A;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: "你想问哪一件事？" } });
    const calls0 = judge.calls();

    const a = await chat9(f, T9_TEXT_A, "g5a3b-auto-a");
    expect(a.statusCode, a.body).toBe(200);
    expect(a.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(calls0 + 1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    expect(String(state.entities[f.actorId]!.attrs.story_testimony ?? "")).toBe("");
    const earlyPrompt = model.prompts[0]!.text;
    expect(earlyPrompt).not.toContain(T9_TESTIMONY);
    const firstContext = JSON.stringify(judge.states()[calls0]);
    expect(firstContext).not.toContain(T9_POINTS_ATTR);
    expect(firstContext).not.toContain("ts_zhou_timeline");
    expect(firstContext).not.toContain(T9_TESTIMONY);

    model.rules[ZHOU] = { kind: "speak", content: T9_TESTIMONY, target: "林晓" };
    answer = T9_PARTIAL_B;
    const b = await chat9(f, T9_TEXT_B, "g5a3b-auto-b");
    expect(b.statusCode, b.body).toBe(200);
    expect(b.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(calls0 + 2);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toContain("ts_zhou_timeline");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_director_timeline");
    expect(b.body).toContain(T9_TESTIMONY);
    const secondContext = JSON.stringify(judge.states()[calls0 + 1]);
    expect(secondContext).not.toContain(T9_POINTS_ATTR);
    expect(secondContext).not.toContain("story_verify_receipt");
    expect(secondContext).not.toContain("ts_zhou_timeline");
    expect(secondContext).not.toContain("我经手的");
    const zhouPrompt = model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!.text;
    expect(zhouPrompt).toContain(T9_TESTIMONY);
    expect(zhouPrompt).not.toContain("story_t9_points");
    expect(zhouPrompt).not.toContain("story_verify_receipt");
    for (const entry of model.prompts.filter((item) => item.actor !== ZHOU)) {
      expect(entry.text).not.toContain("本轮许可（脚本真源）");
      expect(entry.text).not.toContain("逐字模式");
      expect(entry.text).not.toContain(T9_TESTIMONY);
    }
    const stateView = await get(f, `${f.path}/state`);
    expect(stateView.statusCode, stateView.body).toBe(200);
    expect(stateView.body).not.toContain("story_t9_points");
    expect(stateView.body).not.toContain("story_verify_receipt");
  }, 90_000);

  it("t9 自动同句 AB 一次完成；自动/显式混用后旧请求重放不重复判定", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-auto-ab-one-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_COMPLETE;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const calls0 = judge.calls();
    const ab = await chat9(f, T9_TEXT_AB, "g5a3b-auto-ab");
    expect(ab.statusCode, ab.body).toBe(200);
    expect(ab.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(calls0 + 1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toContain("ts_zhou_timeline");
    const replay = await chat9(f, T9_TEXT_AB, "g5a3b-auto-ab");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(calls0 + 1);
    const explicit = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_AB, clientTurnId: "g5a3b-explicit-new" });
    expect(explicit.statusCode, explicit.body).toBe(409);
    expect(judge.calls()).toBe(calls0 + 1);
  }, 90_000);
});
