/**
 * B1 后半返修红测：
 * 1) latestContiguousRounds 旧实现按 turn 全局分组，跨会话/重用 id 时把不同时间段混在一起；
 *    新语义必须从最新 seq 往前认定「最新会话段」，段内按轮取，不跨段合并，不用最大 turn 冒充最新。
 * 2) readRecentRounds 不能有 3200 条硬截断（seq1 有记录、其后 3200 条非投递时实测为空）；
 *    稀疏 >5 万仍可取到；最多 6 轮。
 * 3) 快照缺失恢复不得继承旧 turn 预算（maxTurns 已满的旧会话不能复活、新会话额度从头算）。
 */
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ApplyOptions, ConversationEvent, Delivery, Entity, Envelope, Proposal, RoomId, Utterance } from "../../../shared/src/index.ts";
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
const ROOM = "room_recent";
const PLR = "plr_self";
const LIN = "npc_lin";
const MA = "npc_ma";
const GATE = "loc_library";

const headers = { origin: "https://galgame.test" };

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

describe("最新会话段按 seq 认定，不按 turn 分组", () => {
  it("不同 id：旧段 (s,1)(s,2) + 新段 (other,1) → 只返回新段第一轮，不混入旧段同 turn", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "旧一" })]),
      record(2, "s", 2, [delivery({ content: "旧二" })]),
      record(3, "other", 1, [delivery({ content: "新一" })]),
    ];
    expect(texts(latestSessionSegment(events))).toEqual(["1:新一"]);
    // 指定会话 s：不能把 other 段的 turn1 并进 s 的 turn1，也不能把旧段 turn2 带回来
    expect(texts(latestSessionSegment(events, "s"))).toEqual(["1:旧一", "2:旧二"]);
  });

  it("重用同 id：旧段 (1,2) + 新段又从 turn1 起 → 只认新段，不跨段合并", () => {
    const events = [
      record(1, "s", 1, [delivery({ content: "旧一" })]),
      record(2, "s", 2, [delivery({ content: "旧二" })]),
      record(3, "s", 1, [delivery({ content: "新一" })]),
    ];
    expect(texts(latestSessionSegment(events))).toEqual(["1:新一"]);
    expect(texts(latestSessionSegment(events, "s"))).toEqual(["1:新一"]);
  });

  it("旧段标记缺席、新段恰一次（跨多轮且同 turn 多事件=Arbiter 单条写入）", () => {
    const events = [
      record(1, "old", 1, [delivery({ content: "OLD-1" })]),
      record(2, "old", 2, [delivery({ content: "OLD-2" })]),
      record(3, "new", 1, [delivery({ content: "NEW-1a" })]),
      record(4, "new", 1, [delivery({ channels: ["action"], content: undefined, action: "点头" })]),
      record(5, "new", 2, [delivery({ content: "NEW-2" })]),
    ];
    const rounds = latestSessionSegment(events);
    expect(texts(rounds)).toEqual(["1:NEW-1a|点头", "2:NEW-2"]);
    const flat = JSON.stringify(rounds);
    expect(flat).not.toContain("OLD-1");
    expect(flat).not.toContain("OLD-2");
    expect(flat.split("NEW-2").length - 1).toBe(1);
  });
});

describe("readRecentRounds 不硬截断、稀疏可读、最多 6 轮、区间读取可行", () => {
  async function storeWith(records: Envelope[], fillerCount: number): Promise<EventSourcedStore> {
    const store = new EventSourcedStore({ worldId: "w1", locId: GATE });
    const all = [...records, ...Array.from({ length: fillerCount }, (_, i) => filler(records.length + i + 1))];
    store.append(ROOM, all);
    return store;
  }

  it("seq1 有一条记录、其后 3200 条非投递事件 → 仍能读到它（旧实现 8×400 硬截断会返回空）", async () => {
    const store = await storeWith([record(1, "s", 1, [delivery({ content: "SPARSE-3200" })])], 3200);
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(texts(rounds)).toEqual(["1:SPARSE-3200"]);
  });

  it("稀疏 >5 万条非投递事件 → 仍能读到记录，且不重复扫同一窗口", async () => {
    const store = await storeWith([record(1, "s", 1, [delivery({ content: "SPARSE-50K" })])], 55_000);
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(texts(rounds)).toEqual(["1:SPARSE-50K"]);
    // 稀疏回溯全部走高效区间读取（eventsBetween），不走全量 filter 的 events()
    expect(store.eventsCalls).toBe(0);
    expect(store.rangeCalls).toBeGreaterThan(0);
    expect(store.rangeCalls).toBeLessThanOrEqual(140);
  });

  it("最多返回最近 6 轮（更早轮次不进）", async () => {
    const records = Array.from({ length: 10 }, (_, i) => record(i + 1, "s", i + 1, [delivery({ content: `T${i + 1}` })]));
    const store = await storeWith(records, 0);
    const rounds = await readRecentRounds(store, ROOM, { sessionId: "s" });
    expect(rounds.map((r) => r.turn)).toEqual([5, 6, 7, 8, 9, 10]);
  });
});

// ---------------------------------------------------------------- 宿主级：恢复不得继承旧 turn 预算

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

describe("快照缺失恢复不继承旧 turn 预算", () => {
  it("旧会话 maxTurns=2 已关闭后：新会话从 turn 0 起、只恢复近期上下文，不复活旧会话", async () => {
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
    for (let i = 0; i < 2; i += 1) {
      await collect(hostA.run(old.id, { clientTurnId: `old-${i}`, utterance: { id: `u${i}`, speaker: PLR, mode: "broadcast", content: `OLD-${i}` } }));
    }
    expect(hostA.get(old.id)?.status).toBe("closed");
    expect(hostA.get(old.id)?.turn).toBe(2);

    // 新进程：同一日志、快照缺失（markMissingSnapshot），新 host 新会话
    const capture: string[] = [];
    const llm = new MockLlm({ handler: (req) => { capture.push(req.messages.map((m) => m.content).join("\n")); return JSON.stringify({ kind: "silent", reason: "test" }); } });
    const hostB = await makeHost(store, llm, policy);
    hostB.markMissingSnapshot(ROOM);
    const fresh = await hostB.open({ roomId: ROOM, participants: [PLR, LIN, MA], maxTurns: 2 });
    expect(fresh.turn).toBe(0);
    await collect(hostB.run(fresh.id, { clientTurnId: "new-0", utterance: { id: "n0", speaker: PLR, mode: "broadcast", content: "NEW-0" } }));
    expect(hostB.get(fresh.id)?.turn).toBe(1); // 从 0 起算，不继承旧 turn
    expect(hostB.get(fresh.id)?.status).toBe("open");
    // 旧会话不能复活：同房间拿到的仍是新会话
    expect(hostB.getByRoom(ROOM)?.id).toBe(fresh.id);
    // 恢复出来的近期上下文在提示词里（旧段内容），但只当作历史，不占额度
    expect(capture.join("\n")).toContain("OLD-0");
    // 第二次提交后额度用尽 → 新会话正常关闭（若继承了旧 turn 会提前/错位）
    await collect(hostB.run(fresh.id, { clientTurnId: "new-1", utterance: { id: "n1", speaker: PLR, mode: "broadcast", content: "NEW-1" } }));
    expect(hostB.get(fresh.id)?.turn).toBe(2);
    expect(hostB.get(fresh.id)?.status).toBe("closed");
  });
});
