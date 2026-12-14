/**
 * P1-1 / P1-2 / P1-3 的真实链路回归（真 createApp + 真 HTTP/SSE + 真文件存档，只替换模型返回）。
 *
 * 修复前 App.tsx 的判定 = committed && 玩家回显正文全等（delivery.content === utterance.content）：
 * - NPC 沉默/无效目标时也会「成功」→ 自动核对误推进（本文件 `legacy()` 复现）；
 * - 正文带未认识 NPC 真名时回显被脱敏 → 永远匹配不上 → 自动核对不触发（本文件 `legacy()` 复现）。
 *
 * 断言对象是新判定 decideAutoVerify（稳定 utteranceId + 投递关系），并且 `legacy()` 用同一批真实事件
 * 证明旧规则确实会误判——不靠手造事件类型。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { ConversationEvent } from "../../../packages/shared/src/contract/v2.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { decideAutoVerify, initialTurnTrace, reduceTurnTrace } from "../../web/src/turn-trace.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const CONTENT = "content";
const headers = { origin: "https://galgame.test", "x-user-id": "u_auto_verify" };
const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";

afterAll(() => vi.restoreAllMocks());

function testConfig(dataDir: string): ServerConfig {
  return {
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: CONTENT,
    adminToken: "dev-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

type Sse = { type: string; data: Record<string, unknown> };
type Call = { actorId: string };
/** 每个 NPC 的固定返回；不在表里 = 沉默（真 silent 决策，不伪造事件）。 */
type Plan = Record<string, { target?: string; content: string } | "silent" | "think">;

function sse(body: string): Sse[] {
  return body
    .split("\n\n")
    .filter(Boolean)
    .flatMap((block) => {
      const type = /^event: (.+)$/m.exec(block)?.[1];
      const raw = /^data: (.+)$/m.exec(block)?.[1];
      return type && raw ? [{ type, data: JSON.parse(raw) as Record<string, unknown> }] : [];
    });
}

interface Fixture {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  plan: { current: Plan };
  dataDir: string;
  restore: () => void;
}

async function boot(dataDir: string): Promise<Fixture> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(testConfig(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const plan = { current: {} as Plan };
  const holder = { actorId: "" };
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req) => {
    const actorId = req.actorId ?? "";
    calls.push({ actorId });
    const next = plan.current[actorId];
    const obj =
      next === "silent" || next === undefined
        ? { kind: "silent", reason: "probe_silent" }
        : next === "think"
          ? { kind: "think", mental: { thought: "先看着他。", salience: 2 } }
          : { kind: "speak", utterance: { mode: "addressed", target: next.target ?? holder.actorId, content: next.content, action: "把声音压低" } };
    const raw = JSON.stringify(obj);
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  });

  const app = Fastify();
  registerRoutes(app, deps);
  const res = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  expect(res.statusCode, res.body).toBe(200);
  const { roomId, actorId } = res.json<{ roomId: string; actorId: string }>();
  holder.actorId = actorId;
  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, plan, dataDir, restore: () => spy.mockRestore() };
}

async function inspect(f: Fixture, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/story/inspect`, headers, payload: { step, propId } });
  expect(res.statusCode, res.body).toBe(200);
}

async function talk(f: Fixture, clientTurnId: string, content: string, plan: Plan, target = LIN): Promise<{ events: Sse[]; deliveries: Record<string, unknown>[]; committed: boolean }> {
  f.plan.current = plan;
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/conversation`, headers,
    payload: { actorId: f.actorId, clientTurnId, utterance: { mode: "addressed", target, content } },
  });
  expect(res.statusCode, res.body).toBe(200);
  const events = sse(res.body);
  const deliveries = events
    .filter((e) => e.type === "conversation.utterance")
    .map((e) => e.data.delivery as Record<string, unknown>);
  return { events, deliveries, committed: events.some((e) => e.type === "conversation.committed") };
}

function trace(events: Sse[], actorId: string) {
  return events.reduce(
    (state, entry) => reduceTurnTrace(state, entry.data as unknown as ConversationEvent, actorId),
    initialTurnTrace(),
  );
}

/**
 * 修复前 App.tsx 的判定（照抄当时逻辑）：committed && 玩家回显正文全等。
 * 只用来证明「同一批真实事件在旧规则下会误判」，不是新实现的一部分。
 */
function legacy(events: Sse[], actorId: string, sentContent: string): { autoVerify: boolean; echoedEqual: boolean; committed: boolean } {
  let committed = false;
  let echoedEqual = false;
  for (const entry of events) {
    if (entry.type === "conversation.committed") committed = true;
    if (entry.type !== "conversation.utterance") continue;
    const delivery = entry.data.delivery as Record<string, unknown>;
    if (delivery.to === actorId && delivery.speaker === actorId) echoedEqual = delivery.content === sentContent;
  }
  return { autoVerify: committed && echoedEqual, echoedEqual, committed };
}

const draft = (content: string, target = LIN) => ({ mode: "addressed", target, content });

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-auto-verify-"));
  const f = await boot(dataDir);
  try {
    await fn(f);
  } finally {
    await f.app.close();
    f.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("P1-1 目标 NPC 没真回复时，旧规则会误推进、新规则不推进", () => {
  it("NPC 沉默：committed 但玩家没收到任何回复 → 旧规则 autoVerify=true（缺陷），新规则 no-reply", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "我把工作证给你看：上面写着周文英，五十二岁。她今晚是在这里值班吗？";
      const r = await talk(f, "p1-silent", sent, { [LIN]: "silent" });
      expect(r.committed).toBe(true);
      // 玩家只收到自己的回显，没有 NPC 台词
      expect(r.deliveries.filter((d) => d.speaker !== f.actorId)).toHaveLength(0);
      const old = legacy(r.events, f.actorId, sent);
      expect(old).toMatchObject({ committed: true, echoedEqual: true, autoVerify: true }); // 修复前的误推进
      const now = decideAutoVerify(trace(r.events, f.actorId), f.actorId, draft(sent));
      expect(now).toMatchObject({ autoVerify: false, reason: "no-reply" });
    });
  });

  it("无效目标（模型被判 invalid_target，没有投递）：旧规则误推进，新规则不推进", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "你今晚来过闭架库吗？";
      // 玩家对在场的林静说话，但模型把 target 写成不在场的陈默 → invalid_target，纠正一次后仍无投递
      const r = await talk(f, "p1-invalid", sent, { [LIN]: { target: MA, content: "我不认识他。" } });
      expect(r.committed).toBe(true);
      expect(r.deliveries.filter((d) => d.speaker !== f.actorId)).toHaveLength(0);
      const old = legacy(r.events, f.actorId, sent);
      expect(old).toMatchObject({ committed: true, echoedEqual: true, autoVerify: true }); // 修复前的误推进
      expect(decideAutoVerify(trace(r.events, f.actorId), f.actorId, draft(sent))).toMatchObject({
        autoVerify: false,
        reason: "no-reply",
      });
    });
  });

  it("目标 NPC 只做心理活动（think，不投递台词）→ 不推进", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "你刚才看见谁进闭架库了？";
      const r = await talk(f, "p1-think", sent, { [LIN]: "think" });
      expect(r.committed).toBe(true);
      expect(r.deliveries.filter((d) => d.speaker !== f.actorId)).toHaveLength(0);
      expect(decideAutoVerify(trace(r.events, f.actorId), f.actorId, draft(sent)).autoVerify).toBe(false);
    });
  });
});

describe("P1-3 正文脱敏：旧规则匹配失败、新规则用稳定标识仍然核对", () => {
  it("玩家回显含未认识真名被脱敏 → 旧规则 autoVerify=false（缺陷），新规则 ok", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "我去找陈默确认一下工作证上周文英的事，她今晚是在这里值班吗？";
      const r = await talk(f, "p1-masked", sent, { [LIN]: { target: f.actorId, content: "值班的不是他。" } });
      const self = r.deliveries.find((d) => d.speaker === f.actorId);
      expect(self, JSON.stringify(r.deliveries)).toBeTruthy();
      // 真实脱敏：回显正文与玩家发出的原文不同（陈默 → 外貌占位名）
      expect(self!.content).not.toBe(sent);
      expect(String(self!.content)).toContain("背着单肩包");
      // 脱敏不得只遮 NPC 台词：原文里的真名同样不能出现在下发事件里
      expect(JSON.stringify(r.events)).not.toContain("陈默");
      expect(legacy(r.events, f.actorId, sent).autoVerify).toBe(false); // 修复前的漏核对
      const now = decideAutoVerify(trace(r.events, f.actorId), f.actorId, draft(sent));
      expect(now).toMatchObject({ autoVerify: true, reason: "ok", utteranceId: `utt_p1-masked` });
      expect(now.replyUtteranceId).toBeTruthy();
    });
  });

  it("相同文本连续两次（不同 clientTurnId）→ 两次都是独立发言，稳定 ID 不同", async () => {
    let fakeNow = Date.now();
    // 生产 TalkBudget 有 30s 最短回信间隔：只推进测试时钟，不绕过规则
    const timeSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      await withFixture(async (f) => {
        await inspect(f, "t1", "lib_stretcher");
        const sent = "你刚才看见谁进闭架库了？";
        const plan: Plan = { [LIN]: { target: f.actorId, content: "我只看见值班的人。" } };
        const first = await talk(f, "p1-same-1", sent, plan);
        fakeNow += 31_000;
        const second = await talk(f, "p1-same-2", sent, plan);
        const d1 = decideAutoVerify(trace(first.events, f.actorId), f.actorId, draft(sent));
        const d2 = decideAutoVerify(trace(second.events, f.actorId), f.actorId, draft(sent));
        expect(d1.autoVerify && d2.autoVerify).toBe(true);
        expect(d1.utteranceId).toBe("utt_p1-same-1");
        expect(d2.utteranceId).toBe("utt_p1-same-2");
        expect(d1.replyUtteranceId).not.toBe(d2.replyUtteranceId);
      });
    } finally {
      timeSpy.mockRestore();
    }
  });
});

describe("P1-2 断流重试/重放：同一请求不得重复判定或推进", () => {
  it("同一 clientTurnId 重放：不重复调模型、会话轮次不变、稳定 ID 不变", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "我把工作证给你看，她今晚是在这里值班吗？";
      const plan: Plan = { [LIN]: { target: f.actorId, content: "值班的人已经死了。" } };
      const first = await talk(f, "p1-replay", sent, plan);
      const callsAfterFirst = f.calls.length;
      const turnAfterFirst = (await f.deps.store.snapshot(f.roomId)).room.scene;
      const second = await talk(f, "p1-replay", sent, plan);
      expect(f.calls.length).toBe(callsAfterFirst); // 重放不再调模型
      expect((await f.deps.store.snapshot(f.roomId)).room.scene).toEqual(turnAfterFirst);
      const d1 = decideAutoVerify(trace(first.events, f.actorId), f.actorId, draft(sent));
      const d2 = decideAutoVerify(trace(second.events, f.actorId), f.actorId, draft(sent));
      expect(d2).toEqual(d1);
      expect(d2).toMatchObject({ autoVerify: true, utteranceId: "utt_p1-replay" });
      // 把两次回放拼起来再判（前端重放时事件会二次到达）：稳定 ID 去重，仍是一条
      const merged = trace([...first.events, ...second.events], f.actorId);
      expect(merged.replies).toHaveLength(1);
      expect(merged.selfUtteranceIds).toEqual(["utt_p1-replay"]);
      expect(decideAutoVerify(merged, f.actorId, draft(sent)).autoVerify).toBe(true);
    });
  });

  it("断流（只收到玩家回显、没有 committed）→ 不判定，等重试成功后再判", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const sent = "你今晚见过谁？";
      const plan: Plan = { [LIN]: { target: f.actorId, content: "换班的人来过。" } };
      const full = await talk(f, "p1-broken", sent, plan);
      const echoOnly = full.events.filter((e) => e.type === "conversation.utterance" && (e.data.delivery as Record<string, unknown>).speaker === f.actorId);
      const broken = trace(echoOnly, f.actorId);
      expect(broken.committed).toBe(false);
      expect(decideAutoVerify(broken, f.actorId, draft(sent))).toMatchObject({ autoVerify: false, reason: "not-committed" });
      // 同一 ID 重试拿到完整回放后，才允许自动核对
      const retry = await talk(f, "p1-broken", sent, plan);
      expect(decideAutoVerify(trace(retry.events, f.actorId), f.actorId, draft(sent))).toMatchObject({ autoVerify: true, reason: "ok" });
    });
  });
});
