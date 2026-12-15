/**
 * 林静分阶段对话与线索引导（issue #172）：独立验收。
 *
 * 只断言真实知识投影函数（closedStacksKnowledge / closedStacksKnowledgeWithPreview）
 * 与真实消息装配（buildNpcMessages）的阶段、可说/不可说边界和追问方向；
 * 不对模型台词逐字断言，不引入生产凭据。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { expect, it } from "vitest";
import { loadConversationPolicy, loadModes } from "../../../packages/engine/src/v2/delivery.ts";
import { buildNpcMessages } from "../../../packages/engine/src/v2/npc-messages.ts";
import type { Delivery } from "../../../packages/shared/src/index.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  closedStacksKnowledge, closedStacksKnowledgeWithPreview, type ClosedStoryView,
} from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { createApp } from "./bootstrap.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test" };
const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";

async function setup(dataDir: string) {
  const app = Fastify();
  const deps = await createApp({
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  registerRoutes(app, deps);
  return { app, deps };
}

async function openRoom(app: FastifyInstance) {
  const res = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<{ roomId: string; actorId: string }>();
}

const labelOf = (v: ClosedStoryView) => v.persona.find((l) => l.source === "披露阶段")?.text ?? "";
const stanceOf = (v: ClosedStoryView, audience: "direct" | "bystander") =>
  v.stance.find((l) => l.audience === audience)?.text ?? "";
const json = (v: ClosedStoryView) => JSON.stringify(v);

it("还书闲聊与首次调查：真实开局是“引导”而不是“普通”，两类问法都有可说/不可说/追问方向", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-guidance-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    // 开局 story_step=t1，且 t1.doneOnTalk 就是林静 → 投影按“当前调查目标”选引导。
    const lin = closedStacksKnowledge(base, LIN)!;
    expect(labelOf(lin)).toContain("引导");

    const direct = stanceOf(lin, "direct");
    // 还书闲聊：只说还书与闭架库规矩，自然接话，不主动把话引到案子上。
    expect(direct).toContain("只是还书就自然接话");
    expect(direct).toContain("收下、盖章");
    // 首次调查：问到值班/钥匙时给可追问方向，而不是一次说尽。
    expect(direct).toContain("出示工作证");
    expect(direct).toContain("说明来意");
    expect(direct).toContain("分开问");
    expect(direct).toContain("不可说");
    expect(direct).toContain("追问方向");

    // 可说事实：闭架库规矩、今晚有人值班、本人一楼亲历。
    const text = json(lin);
    expect(text).toContain("闭架库平时不开");
    expect(text).toContain("今晚闭架库确实有人值班");
    expect(text).toContain("20:10 前后听见楼上有人喊保安");

    // 不可说事实：secret 与 t1/t2 证词原文都不进未交付视图；t1 前连钥匙数量也不能泄露。
    expect(text).not.toContain("今晚闭架库值班的是周文英");
    expect(text).not.toContain("周文英今晚值班");
    expect(text).not.toContain("几乎同时在古籍部");
    expect(text).not.toContain("一把在古籍部");
    expect(text).not.toContain("另一把在古籍部");
    expect(text).not.toContain("两把钥匙");
    expect(text).not.toContain("另一把");
    // 条件未满足：值班安排/钥匙去向仍在“不能主动说”。
    expect(JSON.stringify(lin.withheld)).toContain("值班安排和钥匙的去向");
    expect(lin.authoritative).toEqual([]);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("条件不足：只出示工作证时进入部分披露，只承认证件、不一次交出钥匙去向", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-partial-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    const state = structuredClone(base);
    state.entities[LIN]!.attrs["story_known_evidence"] = "ev_work_id";
    const lin = closedStacksKnowledge(state, LIN)!;

    expect(labelOf(lin)).toContain("部分披露");
    const direct = stanceOf(lin, "direct");
    expect(direct).toContain("先说一半");
    expect(direct).toContain("证件上的人你认识");
    expect(direct).toContain("不一口气把钥匙的去向说完");
    expect(direct).toContain("分开问");

    // 已见证据只作“对方出示过”，不等于授权承认/交付证词。
    expect(JSON.stringify(lin.known)).toContain("对方已经向你出示过");
    expect(lin.authoritative).toEqual([]);
    const text = json(lin);
    expect(text).not.toContain("今晚闭架库值班的是周文英");
    expect(text).not.toContain("一把在古籍部");
    expect(text).not.toContain("两把钥匙");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("正式交付后追问：已交付证词进权威段，追问不否认/不改口/不加新细节，也不泄露后续答案", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-followup-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    const state = structuredClone(base);
    state.entities[LIN]!.attrs["story_testimony"] = "ts_lin_keys";
    const lin = closedStacksKnowledge(state, LIN)!;

    expect(labelOf(lin)).toContain("已交付后追问");
    const authoritative = JSON.stringify(lin.authoritative);
    expect(authoritative).toContain("周文英今晚值班");
    expect(authoritative).toContain("本人陈述");
    expect(authoritative).toContain("一把在古籍部");
    const direct = stanceOf(lin, "direct");
    expect(direct).toContain("不能否认或改口");
    expect(direct).toContain("不猜谁杀了死者");

    // 交付后不再保留“要等工作证”的回避；未看见/未解锁的后续答案仍不进提示。
    expect(lin.withheld).toEqual([]);
    const text = json(lin);
    expect(text).not.toContain("今晚闭架库值班的是周文英");
    expect(text).not.toContain("法医说");
    expect(text).not.toContain("私配过闭架库钥匙");
    expect(text).not.toContain("铜书压");

    // 同一馆员连续两步：记录第一条证词，第二条只能在精确许可中出现。
    const actor = state.room.members.find((m) => m.role === "player")!.actorId;
    state.entities[actor]!.attrs["story_step"] = "t2";
    const second = closedStacksKnowledgeWithPreview(state, LIN, {
      formalPermit: { taskId: "t2", testimonyId: "ts_lin_second_key", directTargetId: LIN },
    })!;
    expect(labelOf(second)).toContain("引导");
    expect(stanceOf(second, "direct")).toContain("领用");
    expect(second.authoritative).toEqual(lin.authoritative);
    expect(second.permit).toBeUndefined();
    const licensed = second.permitCandidate!;
    expect(labelOf(licensed)).toContain("当轮正式");
    expect(licensed.permit?.exact?.content).toBeTruthy();
    expect(json(closedStacksKnowledge(state, LIN)!)).not.toContain(licensed.permit!.exact!.content);
    expect(licensed.authoritative).toEqual(lin.authoritative);
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("普通交流兜底（主线不可达，纯投影）：只聊还书与规矩，不主动聊案情", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-normal-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    // 现有条件表达不了“开局仍只是还书闲聊”：t1 的 doneOnTalk 就是林静，
    // 投影必然选引导。这里用“剧情未推进/步骤缺失”的旧档态验证普通交流文案本身安全。
    const state = structuredClone(base);
    state.entities[base.room.members.find((m) => m.role === "player")!.actorId]!.attrs["story_step"] = "";
    const lin = closedStacksKnowledge(state, LIN)!;
    expect(labelOf(lin)).toContain("普通交流");
    const direct = stanceOf(lin, "direct");
    expect(direct).toContain("按还书或普通闲聊接话");
    expect(direct).toContain("不可说");
    expect(direct).toContain("追问方向");
    expect(json(lin)).not.toContain("今晚闭架库值班的是周文英");
    expect(json(lin)).not.toContain("一把在古籍部");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("旁听：五种阶段都同时给直问/旁听两行；旁听不替答、不公开谈私事", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-bystander-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    const playerId = base.room.members.find((m) => m.role === "player")!.actorId;
    const stateOf = (mutate?: (s: typeof base) => void) => {
      const s = structuredClone(base);
      mutate?.(s);
      return closedStacksKnowledge(s, LIN)!;
    };
    const views = [
      stateOf((s) => { s.entities[playerId]!.attrs["story_step"] = ""; }), // 普通
      stateOf(), // 引导（开局）
      stateOf((s) => { s.entities[LIN]!.attrs["story_known_evidence"] = "ev_work_id"; }), // 部分
      stateOf((s) => { s.entities[LIN]!.attrs["story_testimony"] = "ts_lin_keys"; }), // 追问
      closedStacksKnowledgeWithPreview(base, LIN, {
        formalPermit: { taskId: "t1", testimonyId: "ts_lin_keys", directTargetId: LIN },
      })!.permitCandidate!, // 当轮正式（纯预演）
    ];
    for (const v of views) {
      expect(v.stance.map((l) => l.source)).toEqual(["直问", "旁听"]);
      const bystander = stanceOf(v, "bystander");
      expect(bystander).toContain("不要替别人回答");
      expect(bystander).toContain("不抢答");
      expect(json(v)).not.toContain("今晚闭架库值班的是周文英");
    }
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("真实消息装配：阶段行与边界行按直问/旁听分开渲染，许可段只在作用域预演出现", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-messages-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const path = `/api/v1/rooms/${roomId}`;
    const state = await deps.store.snapshot(roomId);
    const player = state.room.members.find((m) => m.role === "player")!.actorId;
    const moved = await app.inject({
      method: "POST", url: `${path}/map/travel`, headers, payload: { actorId: player, locId: "loc_library" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const movedState = await deps.store.snapshot(roomId);
    const present = Object.values(movedState.entities).map((e) => ({ id: e.id, name: e.name, kind: e.kind }));
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
    const delivery = (over: Partial<Delivery> = {}): Delivery => ({
      to: LIN, speaker: player, utteranceId: "u1", mode: "addressed", target: LIN,
      channels: ["content"], content: "林老师，今晚谁值班？", ...over,
    });
    const system = (all: Delivery[], story: ClosedStoryView, npcState = movedState) => buildNpcMessages({
      npcId: LIN, npcName: "林静", state: npcState, deliveries: all.filter((d) => d.to === LIN),
      sceneText: "", memoryText: "", streak: 0, playerPresent: true, hardCapReached: false,
      listening: false, present, loc: { locId: "loc_library", locName: "图书馆" }, story,
    }, modes, policy).filter((m) => m.role === "system").map((m) => m.content).join("\n");

    // 引导（开局）：直问渲染直问边界，无许可段/权威段，不泄露 secret 与证词。
    const guidance = system([delivery()], closedStacksKnowledge(movedState, LIN)!);
    expect(guidance).toContain("本轮阶段：引导");
    expect(guidance).toContain("她直接问你时");
    expect(guidance).toContain("只是还书就自然接话");
    expect(guidance).not.toContain("你只是旁听时");
    expect(guidance).not.toContain("【剧情·本轮许可（脚本真源）】");
    expect(guidance).not.toContain("【已发生·已确认优先】");
    expect(guidance).not.toContain("周文英今晚值班");
    expect(guidance).not.toContain("一把在古籍部");

    // 部分披露：只出示工作证。
    const partialState = structuredClone(movedState);
    partialState.entities[LIN]!.attrs["story_known_evidence"] = "ev_work_id";
    const partial = system([delivery()], closedStacksKnowledge(partialState, LIN)!, partialState);
    expect(partial).toContain("本轮阶段：部分披露");
    expect(partial).toContain("先说一半");

    // 已交付后追问：权威段出现，许可段不出现。
    const doneState = structuredClone(movedState);
    doneState.entities[LIN]!.attrs["story_testimony"] = "ts_lin_keys";
    const done = system([delivery()], closedStacksKnowledge(doneState, LIN)!, doneState);
    expect(done).toContain("本轮阶段：已交付后追问");
    expect(done).toContain("【已发生·已确认优先】");
    expect(done).toContain("本人陈述");
    expect(done).not.toContain("【剧情·本轮许可（脚本真源）】");

    // 旁听：没有人直接对林静说话，只渲染旁听边界行。
    const bystander = system([], closedStacksKnowledge(movedState, LIN)!);
    expect(bystander).toContain("你只是旁听时");
    expect(bystander).not.toContain("她直接问你时");

    // 作用域预演（仅纯函数）：同轮直问本人才出现许可段，且原文来自剧本真源。
    const permitStory = closedStacksKnowledgeWithPreview(movedState, LIN, {
      formalPermit: { taskId: "t1", testimonyId: "ts_lin_keys", directTargetId: LIN },
    })!.permitCandidate!;
    const formal = system([delivery()], permitStory);
    expect(formal).toContain("本轮阶段：当轮正式披露");
    expect(formal).toContain("【剧情·本轮许可（脚本真源）】");
    expect(formal).toContain("周文英今晚值班。闭架库只有两把钥匙，一把在她身上，一把在古籍部。");
    // 默认视图始终无许可：作用域不匹配时不生成候选。
    const foreign = closedStacksKnowledgeWithPreview(movedState, LIN, {
      formalPermit: { taskId: "t1", testimonyId: "ts_lin_keys", directTargetId: MA },
    })!;
    expect(foreign.permitCandidate).toBeUndefined();
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("私有知识隔离：林静的证词/秘密不会同步给其他角色，别人私事也不进她的视图", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-lin-isolation-"));
  const { app, deps } = await setup(dataDir);
  try {
    const { roomId } = await openRoom(app);
    const base = await deps.store.snapshot(roomId);
    const state = structuredClone(base);
    state.entities[LIN]!.attrs["story_testimony"] = "ts_lin_keys";
    state.entities[LIN]!.attrs["story_known_evidence"] = "ev_work_id";

    expect(JSON.stringify(closedStacksKnowledge(state, LIN))).toContain("周文英今晚值班");
    for (const npc of Object.values(state.entities).filter((e) => e.kind === "npc" && e.id !== LIN)) {
      const other = closedStacksKnowledge(state, npc.id);
      if (!other) continue;
      expect(json(other), npc.id).not.toContain("周文英今晚值班");
      expect(json(other), npc.id).not.toContain("今晚闭架库值班的是周文英");
      expect(json(other), npc.id).not.toContain("一把在古籍部");
      expect(json(other), npc.id).not.toContain("ts_lin_keys");
    }

    // 反向：陈默已交付也不把“借卡进侧门”同步给林静。
    const chenDelivered = structuredClone(base);
    chenDelivered.entities[MA]!.attrs["story_testimony"] = "ts_ma_card";
    const lin = closedStacksKnowledge(chenDelivered, LIN)!;
    expect(json(lin)).not.toContain("我借你的卡进了侧门");
    expect(labelOf(lin)).toContain("引导");
  } finally {
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
