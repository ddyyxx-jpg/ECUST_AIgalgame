/**
 * 自动核对判定的针对性红测（Codex 定向复审的三个反例 + 既有矩阵）：
 *
 * 反例 1：流里只有目标 NPC→玩家 + committed，没有本轮玩家回显 → 不得核对。
 * 反例 2：只有「错误 ID」的玩家回显（如 utt_wrong）+ 目标 NPC→玩家 + committed → 不得核对。
 * 反例 3：玩家→目标 + committed（本轮目标沉默）+ 目标→玩家 + committed（同一 SSE 里追加的 auto 轮）
 *         → 不得核对：首个玩家回合 commit 之后的事件不属于本轮。
 *
 * 另外锁定：绑定的是「服务端按 clientTurnId 派生的真实 utteranceId」（routes.ts:741/1028 的
 * `utt_<clientTurnId>`），不是流里随便出现的回显；本轮公开回复（target 缺省）仍算收到回复。
 */
import { describe, expect, it } from "vitest";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import type { ConversationEvent, Delivery } from "../../../packages/shared/src/contract/v2.ts";
import { decideAutoVerify, expectedUtteranceId, initialTurnTrace, reduceTurnTrace } from "./turn-trace.ts";

const SELF = "plr_player";
const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";
/** 服务端由 clientTurnId 派生的真实本轮回显 ID（routes.ts:741/1028 的 `utt_<clientTurnId>`）。 */
const EXPECTED = expectedUtteranceId("ct-1");

function delivery(over: Partial<Delivery>): Delivery {
  return {
    to: SELF,
    speaker: LIN,
    utteranceId: "utt_reply",
    mode: "addressed",
    channels: ["content"],
    content: "收到。",
    ...over,
  };
}

function utterance(d: Delivery): ConversationEvent {
  return { type: "conversation.utterance", delivery: d };
}

function commit(turn = 1): ConversationEvent {
  return { type: "conversation.committed", sessionId: "s1", turn, proposals: [], state: {} as WorldState };
}

function selfEcho(over: Partial<Delivery> = {}): ConversationEvent {
  return utterance(delivery({ speaker: SELF, to: SELF, utteranceId: EXPECTED, content: "我把工作证给你看", ...over }));
}

function reply(over: Partial<Delivery> = {}): ConversationEvent {
  return utterance(delivery({ speaker: LIN, to: SELF, utteranceId: "utt_reply_1", content: "谁值班我不能说。", ...over }));
}

function traceOf(events: ConversationEvent[], self = SELF) {
  return events.reduce((state, ev) => reduceTurnTrace(state, ev, self), initialTurnTrace());
}

const DRAFT = { mode: "addressed", target: LIN, content: "我把工作证给你看，她今晚是在这里值班吗？" };

const check = (events: ConversationEvent[], draft = DRAFT) => decideAutoVerify(traceOf(events), SELF, draft, EXPECTED);

describe("Codex 定向复审反例（修复前均返回 true，必须变成不核对）", () => {
  it("反例 1：只有目标 NPC→玩家投递 + committed，没有本轮玩家回显 → no-self-echo", () => {
    const decision = check([reply(), commit()]);
    expect(decision).toMatchObject({ autoVerify: false, reason: "no-self-echo" });
  });

  it("反例 2：只有错误 ID 的玩家回显（utt_wrong）+ 目标 NPC→玩家 + committed → no-self-echo", () => {
    const wrongEcho = selfEcho({ utteranceId: "utt_wrong", content: "别的回合/别的话" });
    const decision = check([wrongEcho, reply(), commit()]);
    expect(decision).toMatchObject({ autoVerify: false, reason: "no-self-echo" });
  });

  it("反例 3：本轮沉默 commit 之后追加的 auto 轮「目标→玩家」不得计入本轮 → 不核对", () => {
    const autoClientTurnId = `${EXPECTED.replace(/^utt_/, "")}#auto0`;
    void autoClientTurnId;
    const events = [
      selfEcho(),
      commit(1), // 玩家回合：目标沉默
      reply({ utteranceId: "utt_auto_reply" }), // 同一 SSE 里追加的 auto 轮：目标对玩家说话
      commit(2),
    ];
    const trace = traceOf(events);
    expect(trace.committed).toBe(true);
    expect(trace.replies).toHaveLength(0); // 首个 commit 之后的事件一律不计
    expect(decideAutoVerify(trace, SELF, DRAFT, EXPECTED)).toMatchObject({ autoVerify: false, reason: "no-reply" });
  });

  it("反例 3 对照：本轮 commit 之前的「目标→玩家」仍正常计入", () => {
    const events = [selfEcho(), reply(), commit(1), reply({ utteranceId: "utt_auto_reply" }), commit(2)];
    expect(decideAutoVerify(traceOf(events), SELF, DRAFT, EXPECTED)).toMatchObject({
      autoVerify: true,
      reason: "ok",
      utteranceId: EXPECTED,
    });
  });
});

describe("本轮回显绑定与顺序", () => {
  it("绑定服务端派生的真实 utteranceId，而不是流里第一个玩家回显", () => {
    const other = selfEcho({ utteranceId: "utt_other_room_turn" });
    const trace = traceOf([other, selfEcho(), reply(), commit()]);
    expect(trace.selfEchoes.map((echo) => echo.utteranceId)).toEqual(["utt_other_room_turn", EXPECTED]);
    const decision = decideAutoVerify(trace, SELF, DRAFT, EXPECTED);
    expect(decision).toMatchObject({ autoVerify: true, utteranceId: EXPECTED });
  });

  it("回复早于本轮回显（旧投递）→ reply-before-self", () => {
    const decision = check([reply(), selfEcho(), commit()]);
    expect(decision).toMatchObject({ autoVerify: false, reason: "reply-before-self" });
  });

  it("expectedUtteranceId 与服务端派生一致（utt_<clientTurnId>）", () => {
    expect(expectedUtteranceId("1797_1")).toBe("utt_1797_1");
    expect(EXPECTED).toBe("utt_ct-1");
  });
});

describe("既有矩阵保持", () => {
  it("NPC 沉默（只有玩家回显 + committed）→ no-reply", () => {
    expect(check([selfEcho(), commit()])).toMatchObject({ autoVerify: false, reason: "no-reply" });
  });

  it("审核拦截/投递失败（committed + 错误事件）→ 不核对", () => {
    const trace = traceOf([
      selfEcho(),
      { type: "conversation.error", sessionId: "s1", code: "E_AUDIT", message: "auditor unavailable" },
      commit(),
    ]);
    expect(trace.errors).toBeGreaterThan(0);
    expect(decideAutoVerify(trace, SELF, DRAFT, EXPECTED).autoVerify).toBe(false);
  });

  it("其他 NPC 回复（不是目标）→ reply-from-other", () => {
    expect(check([selfEcho(), reply({ speaker: MA, utteranceId: "utt_ma" }), commit()])).toMatchObject({
      autoVerify: false,
      reason: "reply-from-other",
    });
  });

  it("目标 NPC 只回复了别人（投递目标不是玩家）→ reply-not-to-player", () => {
    const events = [selfEcho(), reply({ target: MA, channels: ["action"], content: undefined, action: "把文件夹合上" }), commit()];
    expect(check(events)).toMatchObject({ autoVerify: false, reason: "reply-not-to-player" });
  });

  it("未 committed（断流）→ not-committed；非定向发言 → not-addressed", () => {
    expect(check([selfEcho(), reply()])).toMatchObject({ autoVerify: false, reason: "not-committed" });
    const trace = traceOf([selfEcho(), reply(), commit()]);
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, mode: "broadcast" }, EXPECTED).reason).toBe("not-addressed");
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, target: undefined }, EXPECTED).reason).toBe("not-addressed");
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, content: " " }, EXPECTED).reason).toBe("no-content");
  });

  it("本轮公开回复（target 缺省）保持现有口径：算收到回复", () => {
    // 明确文档口径：目标 NPC 公开说给在场的人（没有 target）也算「回复且玩家收到」
    const events = [selfEcho(), reply({ target: undefined }), commit()];
    expect(check(events)).toMatchObject({ autoVerify: true, reason: "ok" });
  });

  it("P1-3 脱敏：回显/回复正文被替换不影响识别（只用稳定 ID 与投递关系）", () => {
    const events = [
      selfEcho({ content: "我去找背着单肩包、手里捏着借阅单的男生确认一下" }),
      reply({ content: "背着单肩包、手里捏着借阅单的男生那孩子今晚没来。" }),
      commit(),
    ];
    expect(check(events, { ...DRAFT, content: "我去找陈默确认一下" })).toMatchObject({
      autoVerify: true,
      reason: "ok",
      replyUtteranceId: "utt_reply_1",
    });
  });

  it("重放/并发：同一事件流应用两次不重复计数（首个 commit 之后的重复也忽略）", () => {
    const events = [selfEcho(), reply(), commit()];
    const once = traceOf(events);
    const twice = events.reduce((state, ev) => reduceTurnTrace(state, ev, SELF), once);
    expect(twice.selfEchoes).toHaveLength(1);
    expect(twice.replies).toHaveLength(1);
    expect(decideAutoVerify(twice, SELF, DRAFT, EXPECTED)).toMatchObject({ autoVerify: true, reason: "ok" });
  });
});
