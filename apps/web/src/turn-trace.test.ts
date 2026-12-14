/**
 * P1-1 / P1-2 / P1-3 的失败复现（先写测试，后改实现）：
 * - 旧规则只看「玩家自己的回显 + committed」就自动核对 → NPC 沉默也会推进；
 * - 旧规则用 delivery.content === utterance.content 认回显 → 正文脱敏后匹配失败，自动核对不触发；
 * - 重放/并发时事件会重复到达 → 同一要求不得重复计数、重复判定。
 *
 * 这里断言的是纯函数（事件流 → 回合事实 → 是否自动核对），输入用真实 ConversationEvent 形状。
 */
import { describe, expect, it } from "vitest";
import type { WorldState } from "../../../packages/shared/src/contract/types.ts";
import type { ConversationEvent, Delivery } from "../../../packages/shared/src/contract/v2.ts";
import { decideAutoVerify, initialTurnTrace, reduceTurnTrace } from "./turn-trace.ts";

const SELF = "plr_player";
const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";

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

function committed(): ConversationEvent {
  // 只有 reducer 用到的字段有意义；state 结构不在本测试范围内
  return {
    type: "conversation.committed",
    sessionId: "s1",
    turn: 1,
    proposals: [],
    state: {} as WorldState,
  };
}

function traceOf(events: ConversationEvent[], self = SELF) {
  return events.reduce((state, ev) => reduceTurnTrace(state, ev, self), initialTurnTrace());
}

/** 玩家自己的回显：投递关系是 to===自己 && speaker===自己；正文可能被脱敏，不能拿正文比。 */
function selfEcho(over: Partial<Delivery> = {}): ConversationEvent {
  return utterance(delivery({ speaker: SELF, to: SELF, utteranceId: "utt_self", content: "我把工作证给你看", ...over }));
}

function reply(over: Partial<Delivery> = {}): ConversationEvent {
  return utterance(delivery({ speaker: LIN, to: SELF, utteranceId: "utt_reply_1", content: "谁值班我不能说。", ...over }));
}

const DRAFT = { mode: "addressed", target: LIN, content: "我把工作证给你看，她今晚是在这里值班吗？" };

describe("P1-1 目标 NPC 没真正回复时不得自动核对", () => {
  it("NPC 沉默（只有玩家回显 + committed）→ 不核对", () => {
    const trace = traceOf([selfEcho(), committed()]);
    expect(trace.committed).toBe(true);
    expect(trace.replies).toHaveLength(0);
    const decision = decideAutoVerify(trace, SELF, DRAFT);
    expect(decision.autoVerify).toBe(false);
    expect(decision.reason).toBe("no-reply");
  });

  it("审核拦截/投递失败（committed + 错误事件，没有任何投递）→ 不核对", () => {
    const trace = traceOf([
      selfEcho(),
      { type: "conversation.error", sessionId: "s1", code: "E_AUDIT", message: "auditor unavailable" },
      committed(),
    ]);
    expect(trace.errors).toBeGreaterThan(0);
    expect(decideAutoVerify(trace, SELF, DRAFT).autoVerify).toBe(false);
  });

  it("其他 NPC 回复（不是目标）→ 不核对", () => {
    const trace = traceOf([selfEcho(), reply({ speaker: MA, utteranceId: "utt_ma" }), committed()]);
    expect(decideAutoVerify(trace, SELF, DRAFT)).toMatchObject({ autoVerify: false, reason: "reply-from-other" });
  });

  it("目标 NPC 只回复了别人（投递目标不是玩家）→ 不核对", () => {
    const trace = traceOf([
      selfEcho(),
      reply({ target: MA, channels: ["action"], content: undefined, action: "把文件夹合上" }),
      committed(),
    ]);
    expect(decideAutoVerify(trace, SELF, DRAFT).autoVerify).toBe(false);
  });

  it("回复早于玩家这一句（旧回合的投递）→ 不核对", () => {
    const trace = traceOf([reply(), selfEcho(), committed()]);
    expect(decideAutoVerify(trace, SELF, DRAFT)).toMatchObject({ autoVerify: false, reason: "reply-before-self" });
  });

  it("未 committed（提交前断流/失败）→ 不核对", () => {
    const trace = traceOf([selfEcho(), reply()]);
    expect(trace.committed).toBe(false);
    expect(decideAutoVerify(trace, SELF, DRAFT)).toMatchObject({ autoVerify: false, reason: "not-committed" });
  });

  it("非定向发言（公开/私语/纯动作）→ 不核对", () => {
    const trace = traceOf([selfEcho(), reply(), committed()]);
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, mode: "broadcast" }).autoVerify).toBe(false);
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, target: undefined }).autoVerify).toBe(false);
    expect(decideAutoVerify(trace, SELF, { ...DRAFT, content: "  " }).autoVerify).toBe(false);
  });
});

describe("P1-3 正文脱敏不得影响回显/回复识别", () => {
  it("玩家回显正文被脱敏（含真名→占位名）仍认得出自己的回显", () => {
    const sent = "我去找陈默确认一下工作证上的周文英";
    const masked = "我去找抱着一摞校刊的女生确认一下工作证上的周文英";
    const trace = traceOf([selfEcho({ content: masked }), reply(), committed()]);
    // 稳定标识（utteranceId）与投递关系判定，不比正文
    expect(trace.selfUtteranceIds).toEqual(["utt_self"]);
    const decision = decideAutoVerify(trace, SELF, { ...DRAFT, content: sent });
    expect(decision).toMatchObject({ autoVerify: true, reason: "ok", utteranceId: "utt_self", replyUtteranceId: "utt_reply_1" });
  });

  it("目标 NPC 回复正文里带未认识真名（也被脱敏）仍算收到回复", () => {
    const trace = traceOf([selfEcho(), reply({ content: "抱着旧档案的女生今晚值班。" }), committed()]);
    expect(decideAutoVerify(trace, SELF, DRAFT).autoVerify).toBe(true);
  });
});

describe("P1-2 重放/并发：同一事件不得重复计数、不得重复判定", () => {
  it("同一回合事件流应用两次（断流重试回放）→ 回显/回复不重复、判定仍只有一次", () => {
    const events = [selfEcho(), reply(), committed()];
    const once = traceOf(events);
    const replayed = events.reduce((state, ev) => reduceTurnTrace(state, ev, SELF), once);
    expect(replayed.selfUtteranceIds).toEqual(["utt_self"]);
    expect(replayed.replies).toHaveLength(1);
    expect(decideAutoVerify(replayed, SELF, DRAFT)).toMatchObject({ autoVerify: true, reason: "ok" });
  });

  it("玩家自己的回显先到两次（SSE 分片/并发）→ 只记一次", () => {
    const trace = traceOf([selfEcho(), selfEcho(), reply(), committed()]);
    expect(trace.selfUtteranceIds).toEqual(["utt_self"]);
  });
});
