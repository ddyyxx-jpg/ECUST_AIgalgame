/**
 * B1 后半返修红测（针对 8a41a6e 的两个反例）：
 *
 * 1) 恢复把会话补到 maxTurns 后必须**在预算/模型/写入之前**终止本轮；
 *    已知幂等重放仍要返回原 committed；之后同房间还能正常新开会话。
 * 2) latestSessionSegment 必须按 seq 倒序找锚点：遇异会话、或同 turn 重复（turn 重用）即停；
 *    同一条 delivery.recorded 内的多条投递要保留（Arbiter 每提交只有一条该事件）。
 *    读取逐窗倒扫，不累计 unshift、不反复解析；稀疏日志无硬截断。
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ConversationEvent, Delivery, Entity, Envelope, Utterance } from "../../../shared/src/index.ts";
import { MockLlm } from "../../../llm/src/mock.ts";
import { DefaultArbiter } from "../arbiter.ts";
import { EventSourcedStore } from "../store.ts";
import { emptyRegistry } from "../registry.ts";
import { EventSourcedMemory } from "../memory.ts";
import { AuditGate } from "../audit.gate.ts";
import { DEFAULT_AUDIT_POLICY, NoopAudit } from "../audit.ts";
import { loadConversationPolicy, loadModes } from "./delivery.ts";
import { SceneManager, type SceneAgentPort } from "./scene.ts";
import { NpcAgent } from "./npc-agent.ts";
import { ConversationAudit } from "./audit.ts";
import { ConversationHostV2 } from "./conversation.ts";
import { latestSessionSegment, readRecentRounds } from "./conversation.recent.ts";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const MODES = `${ROOT}content/v2/utterance-modes.json`;
const POLICY = `${ROOT}content/v2/conversation-policy.json`;
const ROOM = "room_recent2";
const PLR = "plr_self";
const LIN = "npc_lin";
const MA = "npc_ma";
const GATE = "loc_library";

function delivery(over: Partial<Delivery> = {}): Delivery {
  return { to: PLR, speaker: LIN, utteranceId: "u", mode: "addressed", channels: ["content"], content: "台词", ...over };
}
function record(seq: number, sessionId: string, turn: number, deliveries: Delivery[]): Envelope {
  return { v: 1, id: `evt_${seq}`, roomId: ROOM, seq, ts: seq, actorId: "sys", type: "delivery.recorded", payload: { sessionId, turn, deliveries } };
}
function filler(seq: number): Envelope {
  return { v: 1, id: `fill_${seq}`, roomId: ROOM, seq, ts: seq, actorId: "sys", type: "note.filler", payload: {} };
}
function texts(rounds: { turn: number; deliveries: Delivery[] }[]): string[] {
  return rounds.map((r) => `${r.turn}:${r.deliveries.map((d) => d.content ?? d.action ?? "").join("|")}`);
}

describe("最新会话段按 seq 锚点倒找，遇异会话/同轮重用即停", () => {
  it("同会话同 turn 的两条不同 seq 是两次提交（turn 重用），不能合成一轮", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "旧第一次" })]),
      record(2, "s", 1, [delivery({ content: "新一次" })]),
    ];
    // 锚点=最新一条（turn1），再往前同 turn（不是 -1）→ 段在锚点处结束
    expect(texts(latestSessionSegment(events))).toEqual(["1:新一次"]);
    expect(texts(latestSessionSegment(events, "s"))).toEqual(["1:新一次"]);
  });

  it("同一条事件内的多条投递保留为一轮的分片", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "半句" }), delivery({ channels: ["action"], content: undefined, action: "点头" })]),
    ];
    expect(texts(latestSessionSegment(events))).toEqual(["1:半句|点头"]);
  });

  it("指定会话 s 时边界仍按原始 seq 判定：中间夹了别的会话就停，不返回两轮", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "旧段" })]),
      record(2, "other", 1, [delivery({ content: "别段" })]),
      record(3, "s", 2, [delivery({ content: "新段" })]),
    ];
    // 锚点=s 的最新一条(turn2)；往前是 other → 停（不能跳过 other 把 s(turn1) 并进来）
    expect(texts(latestSessionSegment(events, "s"))).toEqual(["2:新段"]);
  });

  it("连续两次单轮各一段（同 id 重用）：只认最新段，旧段标记缺席", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "OLD-SEG" })]),
      record(2, "s", 1, [delivery({ content: "NEW-SEG" })]),
    ];
    const rounds = latestSessionSegment(events);
    expect(texts(rounds)).toEqual(["1:NEW-SEG"]);
    expect(JSON.stringify(rounds)).not.toContain("OLD-SEG");
  });
});

describe("readRecentRounds 逐窗倒扫、无硬截断、最多 6 轮", () => {
  function storeWith(records: Envelope[], fillerCount: number): EventSourcedStore {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    const all = [...records, ...Array.from({ length: fillerCount }, (_, i) => filler(records.length + i + 1))];
    store.append(ROOM, all);
    return store;
  }

  it("seq1 记录 + 其后 3200 条非投递 → 仍能读到；走 eventsBetween 区间读取（spy 计数）", async () => {
    const store = storeWith([record(1, "s", 1, [delivery({ content: "SPARSE-3200" })])], 3200);
    const eventsSpy = vi.spyOn(store, "events");
    const rangeSpy = vi.spyOn(store, "eventsBetween");
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(texts(rounds)).toEqual(["1:SPARSE-3200"]);
    expect(eventsSpy).not.toHaveBeenCalled();
    expect(rangeSpy.mock.calls.length).toBeGreaterThan(0);
    eventsSpy.mockRestore();
    rangeSpy.mockRestore();
  });

  it("稀疏 >5 万仍可读到；窗口数有界（每窗 400 条）", async () => {
    const store = storeWith([record(1, "s", 1, [delivery({ content: "SPARSE-50K" })])], 55_000);
    const rangeSpy = vi.spyOn(store, "eventsBetween");
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(texts(rounds)).toEqual(["1:SPARSE-50K"]);
    expect(rangeSpy.mock.calls.length).toBeLessThanOrEqual(140);
    rangeSpy.mockRestore();
  });

  it("最多 6 轮", async () => {
    const records = Array.from({ length: 10 }, (_, i) => record(i + 1, "s", i + 1, [delivery({ content: `T${i + 1}` })]));
    const rounds = await readRecentRounds(storeWith(records, 0), ROOM, { sessionId: "s" });
    expect(rounds.map((r) => r.turn)).toEqual([5, 6, 7, 8, 9, 10]);
  });

  it("跨窗一致：段被窗口切分时仍只取最新段并正确拼接", async () => {
    const events = [
      record(1, "old", 1, [delivery({ content: "OLD" })]),
      record(500, "s", 1, [delivery({ content: "S1" })]),
      record(501, "s", 2, [delivery({ content: "S2" })]),
    ];
    const fillerBefore = Array.from({ length: 498 }, (_, i) => filler(i + 2));
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    store.append(ROOM, [...events.slice(0, 1), ...fillerBefore, ...events.slice(1)]);
    // 再堆尾部非投递，让 500/501 落在不同窗口（窗口边界附近）
    const tail = Array.from({ length: 900 }, (_, i) => filler(502 + i));
    store.append(ROOM, tail);
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(texts(rounds)).toEqual(["1:S1", "2:S2"]);
  });
});

// ---------------------------------------------------------------- 宿主级：恢复补到 maxTurns 后不得再提交

function entity(id: string, kind: Entity["kind"], name: string): Entity {
  return { id, kind, name, attrs: {}, tags: [], origin: "seed", canon: true, status: "active", createdAt: 0, updatedAt: 0 };
}
function env(seq: number, type: string, payload: unknown): Envelope {
  return { v: 1, id: `evt_${seq}`, roomId: ROOM, seq, ts: seq, actorId: "system", type, payload };
}
const sceneAgent: SceneAgentPort = {
  describe: async ({ locName }) => `开场：${locName}`,
  summarize: async ({ trigger }) => `场景更新（${trigger}）：几人各怀心思`,
};

async function makeHost(store: EventSourcedStore, llm: MockLlm, policy: Awaited<ReturnType<typeof loadConversationPolicy>>) {
  const registry = emptyRegistry();
  const memory = new EventSourcedMemory();
  const arbiter = new DefaultArbiter({ store, registry, memories: memory });
  const modes = await loadModes(MODES);
  const gate = new AuditGate({ arbiter, store, registry, audit: new NoopAudit(), policy: DEFAULT_AUDIT_POLICY });
  return new ConversationHostV2({
    store, arbiter, registry, memory, modes, policy,
    scene: new SceneManager(sceneAgent, () => 1000),
    npc: new NpcAgent({ llm, modes, policy }),
    audit: new ConversationAudit(new NoopAudit(), DEFAULT_AUDIT_POLICY, gate),
  });
}
async function collect(it: AsyncIterable<ConversationEvent>): Promise<ConversationEvent[]> {
  const out: ConversationEvent[] = [];
  for await (const ev of it) out.push(ev);
  return out;
}

describe("恢复补到 maxTurns 的会话：预算/模型/写入之前终止，重放保留，可正常新开", () => {
  it("hostB 用落后快照恢复后 run 不得提交 turn=3、不得调模型/写 seq；旧 id 重放仍返回原 committed", async () => {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    store.append(ROOM, [
      env(1, "entity.created", { entity: entity(GATE, "loc", "图书馆") }),
      env(2, "entity.created", { entity: entity(PLR, "plr", "我") }),
      env(3, "entity.created", { entity: entity(LIN, "npc", "林月") }),
      env(4, "entity.created", { entity: entity(MA, "npc", "马骁") }),
      env(5, "scene.changed", { locId: GATE, presentIds: [PLR, LIN, MA] }),
    ]);
    const policy = await loadConversationPolicy(POLICY);
    const silentLlm = new MockLlm({ handler: () => JSON.stringify({ kind: "silent", reason: "test" }) });
    const hostA = await makeHost(store, silentLlm, policy);
    const old = await hostA.open({ roomId: ROOM, participants: [PLR, LIN, MA], maxTurns: 2 });
    const turn: Utterance = { id: "u0", speaker: PLR, mode: "broadcast", content: "第一轮" };
    await collect(hostA.run(old.id, { clientTurnId: "old-0", utterance: turn }));
    const snap = hostA.exportSessions(ROOM);
    await collect(hostA.run(old.id, { clientTurnId: "old-1", utterance: { ...turn, id: "u1", content: "第二轮" } }));
    expect(hostA.get(old.id)?.turn).toBe(2);
    expect(hostA.get(old.id)?.status).toBe("closed");

    // hostB：从落后快照恢复（turn=1），日志里已有 turn=2
    const llmB = new MockLlm({ handler: () => JSON.stringify({ kind: "silent", reason: "test" }) });
    const hostB = await makeHost(store, llmB, policy);
    const restored = hostB.restoreSessions(snap, ROOM);
    expect(restored.restored).toBe(1);
    const seqBefore = store.seq(ROOM);
    const callsBefore = llmB.calls;

    const blocked = await collect(hostB.run(old.id, { clientTurnId: "new-after-close", utterance: { ...turn, id: "u2", content: "第三轮" } }));
    expect(blocked.some((e) => e.type === "conversation.committed")).toBe(false);
    expect(blocked).toHaveLength(1); // 只回错误，不产出业务事件
    expect(blocked[0]).toMatchObject({ type: "conversation.error", code: "E_DIALOGUE_NOT_FOUND" });
    expect(hostB.get(old.id)?.turn).toBe(2);
    expect(hostB.get(old.id)?.status).toBe("closed");
    expect(store.seq(ROOM)).toBe(seqBefore); // 没有写入（memory.write 等一条都没有）
    expect(llmB.calls).toBe(callsBefore); // 预算/模型之前就终止

    // 已知幂等重放仍要返回原 committed（snap 里带 old-0 的 seen 缓存）
    const replay = await collect(hostB.run(old.id, { clientTurnId: "old-0", utterance: turn }));
    expect(replay.some((e) => e.type === "conversation.committed")).toBe(true);
    expect(store.seq(ROOM)).toBe(seqBefore);

    // 之后可正常新开（同房间新会话从 turn 0 起）
    const fresh = await hostB.open({ roomId: ROOM, participants: [PLR, LIN, MA], maxTurns: 2 });
    const ok = await collect(hostB.run(fresh.id, { clientTurnId: "fresh-0", utterance: { ...turn, id: "u3", content: "新会话第一轮" } }));
    expect(ok.some((e) => e.type === "conversation.committed")).toBe(true);
    expect(hostB.get(fresh.id)?.turn).toBe(1);
  });
});
