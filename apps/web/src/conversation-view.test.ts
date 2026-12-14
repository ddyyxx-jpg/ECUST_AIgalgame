import { describe, expect, it } from "vitest";
import type { Delivery, SceneBeat } from "../../../packages/shared/src/contract/v2.ts";
import {
  DEFAULT_LISTEN_TIMEOUT_MS,
  deliveryParts,
  groupDeliveriesByUtterance,
  initialConversationView,
  insertSceneBeat,
  isListeningExpired,
  linesFromView,
  pendingLinesFor,
  reduceConversationView,
  restoredConversation,
  viewerParts,
} from "./conversation-view.ts";
import type { ConversationView, ReduceCtx } from "./conversation-view.ts";

const ME = "plr_me";
const NPC = "npc_lin";

function delivery(over: Partial<Delivery> = {}): Delivery {
  return {
    to: ME,
    speaker: NPC,
    utteranceId: "u1",
    mode: "broadcast",
    channels: ["content"],
    content: "大家好",
    action: "林雨环顾四周",
    notice: "这句话是对你说的",
    ...over,
  };
}

function beat(id: string, order: SceneBeat["order"], text: string): SceneBeat {
  return { id, kind: "summary", roomId: "room_1", text, createdAt: 1, order };
}

const ctx = (): ReduceCtx => {
  let n = 100;
  return { selfActorId: ME, now: 1_000, lineId: () => ++n };
};

function lineState(lines: ConversationView["lines"]): ConversationView {
  return { ...initialConversationView(), lines };
}

describe("deliveryParts：只渲染 channels 列出的部分，不拿原文兜底", () => {
  it("channels 只列 content 时，即便有 action/notice 字段也不渲染", () => {
    expect(deliveryParts(delivery({ channels: ["content"] }))).toEqual([
      { channel: "content", text: "大家好" },
    ]);
  });

  it("三通道齐全时按 content/action/notice 顺序渲染", () => {
    expect(deliveryParts(delivery({ channels: ["notice", "action", "content"] }))).toEqual([
      { channel: "content", text: "大家好" },
      { channel: "action", text: "林雨环顾四周" },
      { channel: "notice", text: "这句话是对你说的" },
    ]);
  });

  it("通道存在但字段缺失/空串 → 不产生片段（signal 无 content）", () => {
    const d = delivery({ channels: ["content", "action"], content: undefined, action: "" });
    expect(deliveryParts(d)).toEqual([]);
  });

  it("whisper/signal 对非目标只有 action 通道 → 只出 action，不推测内容", () => {
    const d = delivery({ mode: "whisper", channels: ["action"], content: undefined, notice: undefined });
    expect(deliveryParts(d)).toEqual([{ channel: "action", text: "林雨环顾四周" }]);
  });

  it("addressed 的「对 X 说」走 notice 通道", () => {
    const parts = deliveryParts(delivery({ channels: ["content", "notice"], notice: "这句话是对阿哲说的" }));
    expect(parts).toContainEqual({ channel: "notice", text: "这句话是对阿哲说的" });
  });
});

describe("归组：同一 utteranceId 只算一句", () => {
  it("多条 Delivery 按 utteranceId 归组，viewerParts 只取自己的且去重", () => {
    const mine = delivery({ utteranceId: "u7", channels: ["content"], content: "只有我看得到" });
    const other = delivery({ to: "plr_other", utteranceId: "u7", channels: ["content"], content: "别人的" });
    const dup = delivery({ utteranceId: "u7", channels: ["content"], content: "只有我看得到" });
    const groups = groupDeliveriesByUtterance([mine, other, dup]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.deliveries).toHaveLength(3);
    expect(viewerParts(groups[0]!, ME)).toEqual([{ channel: "content", text: "只有我看得到" }]);
  });

  it("不同 utteranceId 分到不同组", () => {
    const groups = groupDeliveriesByUtterance([
      delivery({ utteranceId: "a" }),
      delivery({ utteranceId: "b" }),
    ]);
    expect(groups.map((g) => g.utteranceId)).toEqual(["a", "b"]);
  });
});

describe("scene beat 按 order 插入", () => {
  const player = (id: number) => ({ id, kind: "utterance" as const, speaker: ME, parts: [{ channel: "content" as const, text: "我开口" }], turn: 0 });
  const npc = (id: number) => ({ id, kind: "utterance" as const, speaker: NPC, parts: [], turn: 0 });
  const scene = (id: number) => ({ id, kind: "scene" as const, parts: [{ channel: "notice" as const, text: "总结" }], turn: 0 });

  it("before 插在玩家发言前，after 插在玩家发言后", () => {
    const before = insertSceneBeat([npc(1), player(2), npc(3)], beat("b1", "before", "换地点"), scene(9), ME);
    expect(before.map((l) => l.kind)).toEqual(["utterance", "scene", "utterance", "utterance"]);
    const after = insertSceneBeat([npc(1), player(2), npc(3)], beat("b2", "after", "多人"), scene(10), ME);
    // after 插在最后一条玩家发言之后，但原数组里 npc(3) 在其后 → 位置为 index 2
    expect(after.map((l) => l.id)).toEqual([1, 2, 10, 3]);
  });

  it("没有玩家发言时追加到末尾，不抛错", () => {
    const out = insertSceneBeat([npc(1)], beat("b3", "before", "空"), scene(11), ME);
    expect(out.map((l) => l.id)).toEqual([1, 11]);
  });
});

describe("reduceConversationView", () => {
  it("多条同 utteranceId 的 Delivery 只生成一行；非本人的 Delivery 被忽略", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.utterance", delivery: delivery({ utteranceId: "u1", channels: ["content"], content: "A" }) }, ctx());
    s = reduceConversationView(s, { type: "conversation.utterance", delivery: delivery({ utteranceId: "u1", channels: ["action"], content: undefined, action: "B" }) }, ctx());
    s = reduceConversationView(s, { type: "conversation.utterance", delivery: delivery({ to: "plr_other", utteranceId: "u1", channels: ["content"], content: "X" }) }, ctx());
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]!.parts).toEqual([
      { channel: "content", text: "A" },
      { channel: "action", text: "B" },
    ]);
  });

  it("phase=listening 记录等待起点；speaking 清除", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.phase", sessionId: "s1", phase: "listening" }, ctx());
    expect(s.phase).toBe("listening");
    expect(s.listeningSince).toBe(1_000);
    s = reduceConversationView(s, { type: "conversation.phase", sessionId: "s1", phase: "speaking" }, ctx());
    expect(s.phase).toBe("speaking");
    expect(s.listeningSince).toBeNull();
  });

  it("30s 超时判定：到期前 false，到期后 true（服务端自动恢复时前端清等待态）", () => {
    const s = reduceConversationView(initialConversationView(), { type: "conversation.phase", sessionId: "s1", phase: "listening" }, ctx());
    expect(isListeningExpired(s, 1_000 + DEFAULT_LISTEN_TIMEOUT_MS - 1)).toBe(false);
    expect(isListeningExpired(s, 1_000 + DEFAULT_LISTEN_TIMEOUT_MS)).toBe(true);
  });

  it("scene beat 去重，且按 order 相对玩家发言插入", () => {
    let s = lineState([
      { id: 1, kind: "utterance", speaker: NPC, parts: [], turn: 0 },
      { id: 2, kind: "utterance", speaker: ME, parts: [], turn: 0 },
    ]);
    s = reduceConversationView(s, { type: "conversation.scene", beat: beat("b1", "before", "前情") }, ctx());
    s = reduceConversationView(s, { type: "conversation.scene", beat: beat("b1", "before", "前情") }, ctx());
    expect(s.beats).toHaveLength(1);
    expect(s.lines.map((l) => l.kind)).toEqual(["utterance", "scene", "utterance"]);
  });

  it("只有 committed 推进权威轮次并清除错误；error 保留 retryable", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.error", sessionId: "s1", code: "E_STORE_FAULT", message: "写失败", retryable: true }, ctx());
    expect(s.error).toEqual({ code: "E_STORE_FAULT", message: "写失败", retryable: true });
    const world = { entities: {}, links: [], room: {} } as never;
    s = reduceConversationView(s, { type: "conversation.committed", sessionId: "s1", turn: 3, proposals: [], state: world }, ctx());
    expect(s.committedTurn).toBe(3);
    expect(s.error).toBeNull();
  });

  it("mental 只展示自己；notice 作为系统行", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.mental", actorId: NPC, mental: { actorId: NPC, thought: "秘密", salience: 3 } }, ctx());
    expect(s.lines).toHaveLength(0);
    s = reduceConversationView(s, { type: "conversation.mental", actorId: ME, mental: { actorId: ME, thought: "我在想", salience: 3 } }, ctx());
    s = reduceConversationView(s, { type: "conversation.notice", text: "系统提示" }, ctx());
    expect(s.lines.map((l) => l.kind)).toEqual(["mental", "notice"]);
  });

  it("opened 初始化参与者并重置视图", () => {
    let s = lineState([{ id: 1, kind: "system", parts: [], turn: 0 }]);
    s = reduceConversationView(s, { type: "conversation.opened", sessionId: "s1", participants: [ME, NPC] }, ctx());
    expect(s.participants).toEqual([ME, NPC]);
    expect(s.lines).toHaveLength(0);
  });
});

describe("linesFromView：通道摊平为 UI 行", () => {
  it("content→npc/player、action→action、notice→system，自己说的话归 player", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.utterance", delivery: delivery({ channels: ["content", "action", "notice"] }) }, ctx());
    const lines = linesFromView(s, { selfActorId: ME, nameOf: (id) => (id === ME ? "我" : "林雨") });
    expect(lines.map((l) => l.kind)).toEqual(["npc", "action", "system"]);
    // 台词用「名字：台词」分句；动作句名字即主语，不再重复
    expect(lines[0]!.text).toBe("林雨：大家好");
    // 同一句已有台词，动作是台词的延续，不重复主语
    expect(lines[1]!.text).toBe("环顾四周");
    const own = reduceConversationView(initialConversationView(), { type: "conversation.utterance", delivery: delivery({ speaker: ME, channels: ["content"] }) }, ctx());
    const ownLines = linesFromView(own, { selfActorId: ME, nameOf: () => "我" });
    expect(ownLines[0]!.kind).toBe("player");
    // 自己说的话不加"你"前缀（行动文本本身已是完整句）
    expect(ownLines[0]!.text).toBe("大家好");
  });

  it("模型台词已以展示名开头时不再重复（#101 回归）", () => {
    let s = initialConversationView();
    s = reduceConversationView(
      s,
      {
        type: "conversation.utterance",
        delivery: delivery({ channels: ["content", "action"], content: "林雨：你是哪个班的？", action: "林雨把文件夹往腋下一夹" }),
      },
      ctx(),
    );
    const lines = linesFromView(s, { selfActorId: ME, nameOf: () => "林雨" });
    expect(lines[0]!.text).toBe("林雨：你是哪个班的？");
    expect(lines[1]!.text).toBe("把文件夹往腋下一夹");
  });

  it("名字后没有分隔符时不剥，避免把语义削掉", () => {
    let s = initialConversationView();
    s = reduceConversationView(
      s,
      { type: "conversation.utterance", delivery: delivery({ channels: ["content"], content: "林雨来了，你们先坐" }) },
      ctx(),
    );
    const lines = linesFromView(s, { selfActorId: ME, nameOf: () => "林雨" });
    // 「林雨来了」不是说话人标签：名字已出现一次，原样展示，不再拼前缀
    expect(lines[0]!.text).toBe("林雨来了，你们先坐");
  });

  it("同一句既有台词又有动作时，动作不再重复主语", () => {
    let s = initialConversationView();
    s = reduceConversationView(s, { type: "conversation.utterance", delivery: delivery({ channels: ["content", "action"], action: "抬眼打量对方" }) }, ctx());
    const lines = linesFromView(s, { selfActorId: ME, nameOf: () => "林雨" });
    expect(lines[0]!.text).toBe("林雨：大家好");
    expect(lines[1]!.text).toBe("抬眼打量对方");
  });
});

describe("linesFromView：自己行动行的 kind 与乐观行一致", () => {
  it("self action（contentless/signal）→ action，不会 pending(动作)→真行(player) 跳样式", () => {
    const view = reduceConversationView(
      initialConversationView(),
      {
        type: "conversation.utterance",
        delivery: { to: ME, speaker: ME, utteranceId: "u_action", mode: "signal", channels: ["action"], action: "把纸条推过去" },
      },
      ctx(),
    );
    const lines = linesFromView(view, { selfActorId: ME, nameOf: () => "你" });
    expect(lines.map((l) => l.kind)).toEqual(["action"]);
    expect(lines[0]!.text).toBe("把纸条推过去");
  });
});

describe("pendingLinesFor（乐观玩家行）", () => {
  const me = ME;

  it("正文 + 动作 → player + narrative 两行", () => {
    expect(pendingLinesFor(initialConversationView(), me, "你好啊", "抬手打了个招呼")).toEqual([
      { kind: "player", text: "你好啊" },
      { kind: "action", text: "抬手打了个招呼" },
    ]);
  });

  it("只有动作（contentless）→ 只有 action 行（与真行 kind 一致）", () => {
    expect(pendingLinesFor(initialConversationView(), me, "", "不动声色地递过去一张纸条")).toEqual([
      { kind: "action", text: "不动声色地递过去一张纸条" },
    ]);
  });

  it("正文为空且无动作 → 不挂 pending", () => {
    expect(pendingLinesFor(initialConversationView(), me, "   ")).toEqual([]);
  });

  it("真行已渲染同一句 → 不重复挂（重试复用同一 clientTurnId，扫全部已渲染行）", () => {
    const view = reduceConversationView(
      initialConversationView(),
      {
        type: "conversation.utterance",
        delivery: { to: me, speaker: me, utteranceId: "u1", mode: "broadcast", channels: ["content"], content: "你好啊" },
      },
      ctx(),
    );
    expect(pendingLinesFor(view, me, "你好啊", undefined, { sinceLineIndex: 0 })).toEqual([]);
    expect(pendingLinesFor(view, me, "另一句", undefined, { sinceLineIndex: 0 })).toEqual([
      { kind: "player", text: "另一句" },
    ]);
  });

  it("新一轮又发完全相同的一句 → 仍显示 pending（去重只看本次派发之后追加的行）", () => {
    const view = reduceConversationView(
      initialConversationView(),
      {
        type: "conversation.utterance",
        delivery: { to: me, speaker: me, utteranceId: "u1", mode: "broadcast", channels: ["content"], content: "你好啊" },
      },
      ctx(),
    );
    expect(pendingLinesFor(view, me, "你好啊", undefined, { sinceLineIndex: view.lines.length })).toEqual([
      { kind: "player", text: "你好啊" },
    ]);
  });
});

describe("B1 刷新/重启：用已提交投递重建 v2 历史", () => {
  it("按 seq 顺序铺出玩家自己与 NPC 的台词；同一 utteranceId 只出行一次（重放/分片不重复）", () => {
    let seq = 0;
    const turns = [
      {
        turn: 1,
        deliveries: [
          delivery({ to: ME, speaker: ME, utteranceId: "u1", channels: ["content"], content: "我说的话" }),
          delivery({ to: ME, speaker: NPC, utteranceId: "u2", channels: ["content"], content: "林雨的回答", target: ME }),
        ],
      },
      {
        turn: 2,
        deliveries: [
          delivery({ to: ME, speaker: ME, utteranceId: "u3", channels: ["content"], content: "第二句" }),
          // 同一条投递在恢复流里重复到达：按 utteranceId 去重，不重复出行
          delivery({ to: ME, speaker: ME, utteranceId: "u3", channels: ["content"], content: "第二句" }),
        ],
      },
    ];
    const restored = restoredConversation(turns, {
      selfActorId: ME,
      nameOf: (id) => (id === NPC ? "林雨" : id),
      nextLineId: () => (seq += 1),
    });
    expect(restored.lines.map((line) => line.kind)).toEqual(["player", "npc", "player"]);
    expect(restored.lines[0]!.text).toBe("我说的话");
    expect(restored.lines[1]!.text).toContain("林雨的回答");
    expect(restored.lines[2]!.text).toBe("第二句");
    expect(restored.view.committedTurn).toBe(2);
  });

  it("没有历史时为空；通知通道不冒充台词（旁听提示按系统行铺）", () => {
    const empty = restoredConversation([], {
      selfActorId: ME,
      nameOf: (id) => id,
      nextLineId: () => 1,
    });
    expect(empty.lines).toEqual([]);
    expect(empty.view.committedTurn).toBe(0);

    let id = 0;
    const noticeOnly = restoredConversation([
      { turn: 1, deliveries: [delivery({ to: ME, speaker: NPC, utteranceId: "n1", channels: ["notice"], content: undefined, action: undefined, notice: "这句话是对你说的" })] },
    ], { selfActorId: ME, nameOf: (id2) => id2, nextLineId: () => (id += 1) });
    expect(noticeOnly.lines).toEqual([{ id: noticeOnly.lines[0]!.id, kind: "system", text: "这句话是对你说的" }]);
  });
});

describe("B1 定向返修：重复 utteranceId 必须按会话/轮次/说话人区分", () => {
  const NPC_A = "npc_a";
  const NPC_B = "npc_b";

  it("三个不同会话、均 turn=1、同 utteranceId：三条台词各自独立，不被冠错名字", () => {
    let id = 0;
    const turns = [
      { sessionId: "conv_1", turn: 1, seq: 10, deliveries: [delivery({ speaker: NPC_A, utteranceId: "dup", content: "同一句" })] },
      { sessionId: "conv_2", turn: 1, seq: 20, deliveries: [delivery({ speaker: NPC_B, utteranceId: "dup", content: "第二人说的话" })] },
      { sessionId: "conv_3", turn: 1, seq: 30, deliveries: [delivery({ speaker: NPC_A, utteranceId: "dup", content: "同一句" })] },
    ];
    const restored = restoredConversation(turns, {
      selfActorId: ME,
      nameOf: (npc) => (npc === NPC_A ? "甲" : npc === NPC_B ? "乙" : npc),
      nextLineId: () => (id += 1),
    });
    expect(restored.lines).toHaveLength(3);
    // NPC 台词会带「说话人：」前缀（渲染规则），关键是三句各自独立、第二句不能冠成甲
    expect(restored.lines.map((line) => line.text)).toEqual(["甲：同一句", "乙：第二人说的话", "甲：同一句"]);
    expect(restored.lines[1]!.text).not.toContain("甲");
    expect(restored.view.sessionId).toBe("conv_3");
  });

  it("会话 id 因快照丢失重号时（同会话/同轮/同 speaker/同 utteranceId）仍按事件 seq 区分", () => {
    let id = 0;
    const turns = [
      // 快照丢失后新会话又从 conv_1、turn=1 开始，模型 fallback 也复用同一个 utteranceId
      { sessionId: "conv_1", turn: 1, seq: 100, deliveries: [delivery({ speaker: NPC_A, utteranceId: "utt_npc_fallback_0", content: "旧会话的话" })] },
      { sessionId: "conv_1", turn: 1, seq: 900, deliveries: [delivery({ speaker: NPC_A, utteranceId: "utt_npc_fallback_0", content: "新会话的话" })] },
    ];
    const restored = restoredConversation(turns, { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    expect(restored.lines).toHaveLength(2);
    expect(restored.lines.map((line) => line.text)).toEqual(["npc_a：旧会话的话", "npc_a：新会话的话"]);
  });

  it("同一会话/同一轮/同一说话人的同一 utteranceId 分片仍然合并；重放不新增行", () => {
    let id = 0;
    const turn = {
      sessionId: "conv_1",
      turn: 2,
      deliveries: [
        delivery({ speaker: NPC_A, utteranceId: "same", channels: ["content"], content: "半句", action: undefined }),
        delivery({ speaker: NPC_A, utteranceId: "same", channels: ["action"], content: undefined, action: "抬手" }),
      ],
    };
    const once = restoredConversation([turn, turn], { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    // 分片合并成一条会话行（content + action 两段），整批重放也不加行
    expect(once.view.lines).toHaveLength(1);
    expect(once.view.lines[0]!.parts).toHaveLength(2);
    expect(once.lines.map((line) => line.text).join("|")).toContain("半句");
    expect(once.lines.map((line) => line.text).join("|")).toContain("抬手");
  });

  it("恢复后继续新对话归到下一轮；重放已提交轮次不重复出行", () => {
    let id = 0;
    const restored = restoredConversation([
      { sessionId: "conv_1", turn: 1, deliveries: [delivery({ speaker: NPC_A, utteranceId: "u1", content: "旧台词" })] },
    ], { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    expect(restored.view.committedTurn).toBe(1);
    expect(restored.view.lines).toHaveLength(1);
    const ctx = (now: number) => ({ selfActorId: ME, now, lineId: () => (id += 1) });
    // 重放已提交的第 1 轮：先来一条 utterance（被标成 turn=2），再 committed(turn=1) → 超前那条丢掉
    const speculative = reduceConversationView(restored.view, {
      type: "conversation.utterance",
      delivery: delivery({ speaker: NPC_A, utteranceId: "u1", content: "旧台词" }),
    }, ctx(2));
    expect(speculative.lines).toHaveLength(2);
    const replayed = reduceConversationView(speculative, {
      type: "conversation.committed", sessionId: "conv_1", turn: 1, proposals: [], state: {} as never,
    }, ctx(3));
    expect(replayed.lines).toHaveLength(1);
    expect(replayed.committedTurn).toBe(1);
    // 继续新对话：实时投递不带显式 turn，落到 committedTurn + 1 且沿用会话
    const live = reduceConversationView(replayed, {
      type: "conversation.utterance",
      delivery: delivery({ speaker: NPC_B, utteranceId: "u2", content: "新台词" }),
    }, ctx(4));
    expect(live.lines).toHaveLength(2);
    expect(live.lines[1]!.turn).toBe(2);
    expect(live.lines[1]!.sessionId).toBe("conv_1");
    expect(live.lines[1]!.parts.map((part) => part.text).join("")).toContain("新台词");
  });
});

describe("B1 二次返修：重放只清本次流临时行、opened 保留已恢复历史", () => {
  const NPC_A = "npc_a";
  const NPC_B = "npc_b";

  function restoredThree() {
    let id = 0;
    const restored = restoredConversation([
      { sessionId: "s0", turn: 7, seq: 10, deliveries: [delivery({ speaker: NPC_A, utteranceId: "u10", content: "s0 的话" })] },
      { sessionId: "s1", turn: 1, seq: 11, deliveries: [delivery({ speaker: NPC_B, utteranceId: "u11", content: "s1 的话" })] },
      { sessionId: "s2", turn: 1, seq: 12, deliveries: [delivery({ speaker: NPC_A, utteranceId: "u12", content: "s2 的话" })] },
    ], { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    return { restored, nextId: () => (id += 1) };
  }

  it("重放 s2 的 utterance + committed(turn=1)：只丢本次临时行，s0/turn7 等已提交记录不消失", () => {
    const { restored, nextId } = restoredThree();
    expect(restored.view.lines).toHaveLength(3);
    const ctx = (now: number) => ({ selfActorId: ME, now, lineId: nextId });
    const pending = reduceConversationView(restored.view, {
      type: "conversation.utterance",
      delivery: delivery({ speaker: NPC_A, utteranceId: "u12", content: "s2 的话" }),
    }, ctx(1));
    expect(pending.lines).toHaveLength(4); // 重放先产生一条临时行
    const replayed = reduceConversationView(pending, {
      type: "conversation.committed", sessionId: "s2", turn: 1, proposals: [], state: {} as never,
    }, ctx(2));
    expect(replayed.lines).toHaveLength(3); // 只移除这条临时行
    expect(replayed.lines.map((line) => line.parts.map((p) => p.text).join(""))).toEqual([
      "s0 的话", "s1 的话", "s2 的话",
    ]);
    expect(replayed.committedTurn).toBe(1);
  });

  it("重放更早轮次（同会话 turn7 已提交过）也不会多行", () => {
    let id = 0;
    const restored = restoredConversation([
      { sessionId: "s0", turn: 7, seq: 10, deliveries: [delivery({ speaker: NPC_A, utteranceId: "u7", content: "第七轮" })] },
      { sessionId: "s0", turn: 8, seq: 11, deliveries: [delivery({ speaker: NPC_A, utteranceId: "u8", content: "第八轮" })] },
    ], { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    const ctx = (now: number) => ({ selfActorId: ME, now, lineId: () => (id += 1) });
    const pending = reduceConversationView(restored.view, {
      type: "conversation.utterance",
      delivery: delivery({ speaker: NPC_A, utteranceId: "u7", content: "第七轮" }),
    }, ctx(1));
    const replayed = reduceConversationView(pending, {
      type: "conversation.committed", sessionId: "s0", turn: 7, proposals: [], state: {} as never,
    }, ctx(2));
    expect(replayed.lines).toHaveLength(2);
    expect(replayed.committedTurn).toBe(8); // 不因重放旧轮次倒退
  });

  it("恢复后收到 opened（快照丢失后重开会话）：保留已恢复历史、重置临时轮次；新会话同 ID 不合并", () => {
    let id = 0;
    const restored = restoredConversation([
      { sessionId: "conv_1", turn: 1, seq: 10, deliveries: [delivery({ speaker: NPC_A, utteranceId: "same", content: "旧台词" })] },
    ], { selfActorId: ME, nameOf: (npc) => npc, nextLineId: () => (id += 1) });
    const opened = reduceConversationView(restored.view, {
      type: "conversation.opened", sessionId: "conv_2", participants: [ME],
    }, { selfActorId: ME, now: 0, lineId: () => (id += 1) });
    expect(opened.lines).toHaveLength(1); // 旧台词不能因为 opened 消失
    expect(opened.lines[0]!.parts.map((p) => p.text).join("")).toContain("旧台词");
    expect(opened.sessionId).toBe("conv_2");
    expect(opened.committedTurn).toBe(0); // 新会话的临时轮次从 0 起

    // 快照丢失后新会话重号 conv_1、模型复用同一 utteranceId：不得与恢复行合并
    const reused = { ...opened, sessionId: "conv_1" };
    const live = reduceConversationView(reused, {
      type: "conversation.utterance",
      delivery: delivery({ speaker: NPC_A, utteranceId: "same", content: "新台词" }),
    }, { selfActorId: ME, now: 1, lineId: () => (id += 1) });
    expect(live.lines).toHaveLength(2);
    const committed = reduceConversationView(live, {
      type: "conversation.committed", sessionId: "conv_1", turn: 1, proposals: [], state: {} as never,
    }, { selfActorId: ME, now: 2, lineId: () => (id += 1) });
    expect(committed.lines).toHaveLength(2);
  });
});
