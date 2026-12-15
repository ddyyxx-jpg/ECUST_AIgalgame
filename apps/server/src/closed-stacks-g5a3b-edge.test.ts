/**
 * G5a-3b 边界：坏包、错人/私聊/广播/缺前置、自动审核与改写、跨步旧回执。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, events, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T12_ACCEPT, T3_COMPLETE, installJudge, installModel,
} from "./closed-stacks-g5a2.fixture.ts";
import {
  T9_BAD_PACKS, T9_COMPLETE, T9_PARTIAL_A, T9_POINTS_ATTR, T9_TESTIMONY,
  T9_TEXT_A, T9_TEXT_AB, T9_TEXT_B, T9_VERIFY_RECEIPT_ATTR,
  ZHOU, chat9, reachT9,
} from "./closed-stacks-g5a3b.fixture.ts";
import { stepJudgeProfile } from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { buildStepBusiness } from "./story-t3-batch.ts";
import {
  verifyCauseId, verifyReceiptProposal,
} from "./story-verify-receipt.ts";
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

function lastReceipt(list: readonly Envelope[]) {
  const receipt = [...list].reverse().find((event) => event.type === "attr.changed" &&
    (event.payload as { key?: string }).key === T9_VERIFY_RECEIPT_ATTR);
  return receipt ? (receipt.payload as { to: string }).to : undefined;
}

describe("G5a-3b t9 严格坏包与自动技术边界", () => {
  it("显式 t9 全部坏包 409 且零写入；随后可正常完成", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-bad-explicit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_COMPLETE;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const before = await events(f);
    const calls0 = judge.calls();
    for (const [index, [label, pack]] of T9_BAD_PACKS.entries()) {
      answer = pack;
      const res = await verify(f, {
        step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: `bad-explicit-${index}`,
      });
      expect(res.statusCode, `${label}: ${res.body}`).toBe(409);
      expect(res.json().code, label).toBe("E_JEV_FORMAT");
      expect(judge.calls(), label).toBe(calls0 + index + 1);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t9");
      expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? ""), label).toBe("");
      expect((await events(f)).length, label).toBe(before.length);
    }
    answer = T9_COMPLETE;
    const ok = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_AB, clientTurnId: "good-after-bad" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
  }, 90_000);

  it("自动 t9 全部坏包：技术错误不授权/不写剧情，pending 保留，同 ID 不重判，新 ID 可继续", async () => {
    for (const [index, [label, pack]] of T9_BAD_PACKS.entries()) {
      dataDir = await mkdtemp(join(tmpdir(), "g5a3b-bad-auto-"));
      f = await boot(dataDir, undefined, { g4C2b: true });
      installModel(f, { [ZHOU]: { kind: "speak", content: "我明白了。", target: "林晓" } });
      installJudge(f, judgeSwitch(() => T9_COMPLETE));
      await reachT9(f);
      const badJudge = installJudge(f, judgeSwitch(() => pack));
      const id = "g5a3b-bad-auto";
      const bad = await chat9(f, T9_TEXT_A, id);
      expect(bad.statusCode, `${label}: ${bad.body}`).toBe(200);
      expect(bad.body, label).toContain("conversation.committed");
      expect(badJudge.calls(), label).toBe(1);
      const state = await snapshot(f);
      expect(state.entities[f.actorId]!.attrs.story_step, label).toBe("t9");
      expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? ""), label).toBe("");
      expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? ""), label).toBe("");
      const all = await events(f);
      const batch = all.filter((event) => event.causedBy === `evt_conv_${id}`);
      const attrInBatch = batch.filter((event) => event.type === "attr.changed");
      expect(attrInBatch, label).toHaveLength(0);
      expect(bad.body, label).not.toContain(T9_TESTIMONY);
      const pending = all.some((event) => event.type === "attr.changed" &&
        (event.payload as { key?: string }).key === "story_t3_auto_attempt");
      expect(pending, label).toBe(true);
      const again = await chat9(f, T9_TEXT_A, id);
      expect(again.statusCode, label).toBe(409);
      expect(badJudge.calls(), label).toBe(1);
      expect((await events(f)).length, label).toBe(all.length);
      const goodJudge = installJudge(f, judgeSwitch(() => T9_PARTIAL_A));
      const fresh = await chat9(f, T9_TEXT_A, "g5a3b-bad-auto-new");
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(goodJudge.calls(), label).toBe(1);
      expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR], label).toBe("A");
      await closeAndRemove(f, dataDir);
      f = undefined;
    }
  }, 180_000);

  it("自动 t9 改写/审核拒绝/沉默都不落台词与推进；alias 可完成；输入审核拒绝零判定", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-auto-boundary-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_COMPLETE;
    installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const judge = installJudge(f, judgeSwitch(() => answer));
    const rewrittenText = "周文英今晚值班，名单是我经手的，我 18:20 在后门。";
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: rewrittenText, target: "林晓" } });

    const rewritten = await chat9(f, T9_TEXT_A, "bad-rewrite");
    expect(rewritten.statusCode, rewritten.body).toBe(200);
    expect(rewritten.body).not.toContain(T9_TESTIMONY);
    expect(rewritten.body).not.toContain(rewrittenText);
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_director_timeline");

    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const original = audit.review;
    model.rules[ZHOU] = { kind: "speak", content: T9_TESTIMONY, target: "林晓" };
    try {
      audit.review = async (args) => args.actorId === ZHOU
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const blocked = await chat9(f, T9_TEXT_B, "bad-audit");
      expect(blocked.statusCode, blocked.body).toBe(200);
      expect(blocked.body).not.toContain(T9_TESTIMONY);
      expect(judge.calls()).toBe(2);
    } finally {
      audit.review = original;
    }
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");

    model.rules[ZHOU] = { kind: "silent" };
    const silent = await chat9(f, T9_TEXT_A, "bad-silent");
    expect(silent.statusCode, silent.body).toBe(200);
    expect(String((await snapshot(f)).entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");

    model.rules[ZHOU] = { kind: "speak", content: T9_TESTIMONY, target: "林晓" };
    const alias = await chat9(f, T9_TEXT_AB, "good-alias", { alias: true });
    expect(alias.statusCode, alias.body).toBe(200);
    expect(alias.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(4);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t10");
    const afterAlias = (await events(f)).length;
    const promptsBefore = model.prompts.length;
    const replay = await chat9(f, T9_TEXT_AB, "good-alias", { alias: true });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge.calls()).toBe(4);
    expect((await events(f)).length).toBe(afterAlias);
    expect(model.prompts.length).toBe(promptsBefore);

    // 输入审核拒绝：不触发判定/占位。
    await closeAndRemove(f, dataDir);
    f = undefined;
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-input-audit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_COMPLETE));
    await reachT9(f);
    const inputJudge = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const audit2 = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const original2 = audit2.review;
    try {
      audit2.review = async (args) => args.actorId === f!.actorId
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const blockedInput = await chat9(f, T9_TEXT_A, "g5a3b-input-audit");
      expect(blockedInput.statusCode, blockedInput.body).toBe(200);
      expect(inputJudge.calls()).toBe(0);
    } finally {
      audit2.review = original2;
    }
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");
    const auditBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5a3b-input-audit");
    expect(auditBatch.some((event) => event.type === "attr.changed" &&
      (event.payload as { key?: string }).key === "story_t3_auto_attempt")).toBe(false);
  }, 120_000);

  it("t9 错人/广播/私聊/缺前置零判定；t9 期间 t3 旧 v2 回执可重放且互不干扰", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-wrong-target-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_A;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    installModel(f, {});
    const calls0 = judge.calls();
    const target = { target: "npc_closed_yan", text: T9_TEXT_A };
    const wrong = await verify(f, { step: "t9", ...target, clientTurnId: "wrong-target" });
    expect(wrong.statusCode).toBe(409);
    const chatWrong = await chat9(f, T9_TEXT_A, "auto-wrong", { target: "npc_closed_yan" });
    expect(chatWrong.statusCode).toBe(200);
    const chatBroadcast = await chat9(f, T9_TEXT_A, "auto-broadcast", { target: null, mode: "broadcast" });
    expect(chatBroadcast.statusCode).toBe(200);
    const chatPrivate = await chat9(f, T9_TEXT_A, "auto-private", { mode: "whisper" });
    expect(chatPrivate.statusCode).toBe(200);
    expect(judge.calls()).toBe(calls0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");

    // t9 进行中，t3 的旧 v2 回执仍能重放（早期完整批次已在 setup 路径落库）。
    const t3Replay = await verify(f, {
      step: "t3", target: "npc_closed_ma", text: "你借我的卡从侧门进去做什么？", clientTurnId: "g5a2-t3",
    });
    expect(t3Replay.statusCode, t3Replay.body).toBe(200);
    expect(t3Replay.json()).toMatchObject({ ok: true, accepted: true, result: "complete", replay: true });
    expect(judge.calls()).toBe(calls0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");

    // 缺前置：仍在 t8 的房间请求 t9 显式/自动，零判定。
    await closeAndRemove(f, dataDir);
    f = undefined;
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-prereq-room-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const judge2 = installJudge(f, judgeSwitch(() => T9_PARTIAL_A));
    // 只走到 t8（不完成 t8），请求 t9 必须被前置拒绝且零判定。
    const { reachT8Explicit } = await import("./closed-stacks-g5a3a.fixture.ts");
    await reachT8Explicit(f);
    const callsBefore = judge2.calls();
    const earlyExplicit = await verify(f, {
      step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "early-t9",
    });
    expect(earlyExplicit.statusCode).toBe(409);
    expect(judge2.calls()).toBe(callsBefore);
    const earlyAuto = await chat9(f, T9_TEXT_A, "early-auto-t9");
    expect(earlyAuto.statusCode).toBe(200);
    expect(judge2.calls()).toBe(callsBefore);
  }, 120_000);

  it("旧 t9 v1 成功/失败回执可读回；同 clientTurnId 不重判", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-v1-replay-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_A;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const calls0 = judge.calls();
    const profile = stepJudgeProfile("t9")!;
    const task = closedTasks.find((entry) => entry.id === "t9")!;
    const state = await snapshot(f);
    const player = state.entities[f.actorId]!;
    const target = state.entities[ZHOU]!;
    const seq = (await events(f)).at(-1)!.seq;
    const rejectExp = {
      roomId: f.roomId, actorId: f.actorId, playerId: f.actorId, entry: "verify" as const,
      clientTurnId: "old-v1-reject", step: "t9", target: ZHOU, text: "旧版拒绝",
    };
    const rejectReceipt = verifyReceiptProposal(rejectExp, { accepted: false, feedback: "rejected" });
    const rejectCause = {
      v: 1 as const, id: verifyCauseId(f.roomId, seq), roomId: f.roomId, seq: seq + 1,
      ts: Date.now(), actorId: f.actorId, type: "story.verify",
      payload: { step: "t9", clientTurnId: "old-v1-reject", target: ZHOU },
    };
    const appliedReject = await f.deps.arbiter!.apply(f.roomId, [rejectReceipt.proposal], rejectCause, { expectedSeq: seq });
    expect(appliedReject.ok).toBe(true);
    const replayReject = await verify(f, {
      step: "t9", target: ZHOU, text: "旧版拒绝", clientTurnId: "old-v1-reject",
    });
    expect(replayReject.statusCode, replayReject.body).toBe(200);
    expect(replayReject.json()).toMatchObject({ ok: true, accepted: false, replay: true });
    expect(judge.calls()).toBe(calls0);

    const acceptExp = {
      ...rejectExp, clientTurnId: "old-v1-accept", text: "旧版成功",
    };
    const business = buildStepBusiness(profile, {
      player, state: await snapshot(f), task, target,
      prior: "", transition: { result: "complete", points: "", added: ["A", "B"], hitThisRound: "AB" },
    });
    const acceptReceipt = verifyReceiptProposal(acceptExp, { accepted: true });
    const seq2 = (await events(f)).at(-1)!.seq;
    const acceptCause = {
      ...rejectCause, id: verifyCauseId(f.roomId, seq2), seq: seq2 + 1,
      payload: { step: "t9", clientTurnId: "old-v1-accept", target: ZHOU },
    };
    const appliedAccept = await f.deps.arbiter!.apply(
      f.roomId, [...business.proposals, acceptReceipt.proposal], acceptCause, { expectedSeq: seq2 },
    );
    expect(appliedAccept.ok).toBe(true);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t10");
    const replayAccept = await verify(f, {
      step: "t9", target: ZHOU, text: "旧版成功", clientTurnId: "old-v1-accept",
    });
    expect(replayAccept.statusCode, replayAccept.body).toBe(200);
    expect(replayAccept.json()).toMatchObject({ ok: true, accepted: true, replay: true });
    expect(judge.calls()).toBe(calls0);
    expect(lastReceipt(await events(f))).toBeDefined();
  }, 120_000);
});
