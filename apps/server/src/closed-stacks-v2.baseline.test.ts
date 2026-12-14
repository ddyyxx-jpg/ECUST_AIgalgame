/**
 * G0 可重跑基线（只加测试，不改生产逻辑）：
 * 使用 createApp 的原装 ConversationHostV2/SceneManager/TalkBudget/快照恢复，只把
 * LlmSwitch.chat 这个模型端口换成记录器；断言 NPC 实际收到的 messages、玩家实际收到的投递、
 * 核对后的上下文、重启恢复与同 clientTurnId 幂等。不断言任何模型台词。
 *
 * 明确的边界：
 * - 本文件不手动 new ConversationHostV2 / NpcAgent / SceneManager，也不覆盖 deps.conversation；
 *   这些装配错误应由本基线暴露，而不是被测试夹具掩盖。
 * - G1：同时验证重启后的逐收件者历史，以及别名定向发言的实际投递。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const CONTENT = "content";
const headers = { origin: "https://galgame.test", "x-user-id": "u_g0" };
const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;

afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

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
type Call = { req: LlmRequest; prompt: string };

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

function commitOf(events: Sse[]): Record<string, unknown> {
  const ev = events.find((entry) => entry.type === "conversation.committed");
  expect(ev, JSON.stringify(events)).toBeTruthy();
  return ev!.data;
}

interface Fixture {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  dataDir: string;
  restore: () => void;
}

/**
 * 真实 createApp + 真实路由。只 spy LlmSwitch.chat（模型端口）；不构造 host、
 * 不手抄 worldInfo、不手动 restoreSessions，因此装配/恢复断线会直接让本基线失败。
 */
async function boot(dataDir: string, opts: { roomId?: string; actorId?: string; replyTo?: string } = {}): Promise<Fixture> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(testConfig(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const holder = { actorId: opts.actorId ?? "" };
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const raw = JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", target: opts.replyTo ?? holder.actorId, content: "收到。" },
    });
    calls.push({ req, prompt: req.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n") });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  });

  const app = Fastify();
  registerRoutes(app, deps);

  let roomId = opts.roomId;
  let actorId = opts.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("fixture room missing");
  holder.actorId = actorId;

  return { app, deps, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`, dataDir, restore: () => spy.mockRestore() };
}

async function talk(f: Fixture, body: Record<string, unknown>): Promise<Sse[]> {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/conversation`, headers, payload: body });
  expect(res.statusCode, res.body).toBe(200);
  return sse(res.body);
}

async function talkAlias(f: Fixture, body: Record<string, unknown>): Promise<Sse[]> {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/conversation/turns`, headers, payload: body });
  expect(res.statusCode, res.body).toBe(200);
  return sse(res.body);
}

async function move(f: Fixture, locId: string): Promise<void> {
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/map/travel`, headers, payload: { actorId: f.actorId, locId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

async function inspect(f: Fixture, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({
    method: "POST", url: `${f.path}/story/inspect`, headers, payload: { step, propId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json().ok, res.body).toBe(true);
}

function acceptJudge() {
  return {
    decide: async () => ({ answers: {
      verdict: { choice: "accept", probabilities: { accept: 1 } },
      complete: 1,
      grounded: 1,
    } }),
  };
}

async function verify(f: Fixture, payload: Record<string, unknown>) {
  const res = await f.app.inject({ method: "POST", url: `${f.path}/story/verify`, headers, payload });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}

function promptFor(call: Call | undefined): string {
  expect(call, "missing model call").toBeTruthy();
  return call!.prompt;
}

function historyOf(prompt: string) {
  const history = /【更早的对话】\n([\s\S]*?)\n【这一轮】/.exec(prompt);
  expect(history).toBeTruthy();
  return history![1]!;
}

it.each([undefined, "林晓", "林晓（图书馆学生助理）"])("G1 林静定向回复 %s 送达玩家且重放不重复调用", async (replyTo) => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1-reply-"));
  const f = await boot(dataDir, { replyTo });
  try {
    const body = {
      actorId: f.actorId, clientTurnId: "g1-lin",
      utterance: { mode: "addressed", target: "npc_closed_lin", content: "你听见我了吗？" },
    };
    for (let i = 0; i < 2; i++) {
      const events = await talk(f, body);
      const deliveries = events.filter((e) => e.type === "conversation.utterance")
        .map((e) => e.data.delivery as Record<string, unknown>).filter((d) => d.speaker === "npc_closed_lin");
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ to: f.actorId, target: f.actorId, mode: "addressed" });
      expect(commitOf(events).turn).toBe(1);
    }
    expect(f.calls).toHaveLength(1);
    expect(promptFor(f.calls[0])).toContain(f.actorId);
  } finally {
    await f.app.close();
    f.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("G1 无效目标：一次纠正后仍无效则不投递，outcomes 记 invalid_target，原文不外泄", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-g1-invalid-"));
  const f = await boot(dataDir, { replyTo: "不存在的目标" });
  try {
    const events = await talk(f, {
      actorId: f.actorId, clientTurnId: "g1-invalid",
      utterance: { mode: "addressed", target: "npc_closed_lin", content: "你听见我了吗？" },
    });
    const committed = commitOf(events);
    const outcomes = (committed.outcomes ?? []) as Array<Record<string, unknown>>;
    expect(outcomes.length).toBeGreaterThan(0);
    // 主动沉默是 silent 无 reason；无效目标必须可诊断为 invalid_target。
    expect(outcomes.every((o) => o.kind === "silent" && o.reason === "invalid_target")).toBe(true);
    // 无效目标不得产生任何 NPC 投递（玩家自己的台词回显除外），也不能把模型原文/目标串下发。
    const npcDeliveries = events.filter((e) => e.type === "conversation.utterance")
      .map((e) => e.data.delivery as Record<string, unknown>)
      .filter((d) => d.speaker !== f.actorId);
    expect(npcDeliveries).toHaveLength(0);
    const wire = JSON.stringify(events);
    expect(wire).not.toContain("不存在的目标");
    expect(wire).not.toContain("收到。");
    // 每位 NPC 至多两次模型调用：首轮 + 一次纠正。
    expect(f.calls.length).toBeGreaterThan(0);
    expect(f.calls.length % 2).toBe(0);
  } finally {
    await f.app.close();
    f.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
});

describe("G0 基线①：工作证 → 林静对话 → 核对 → 兼容入口 → 重启", () => {
  it("使用生产装配；核对后上下文、同 ID 重放、重启后旧 ID 与同会话", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-a-"));
    let f: Fixture | undefined;
    try {
      f = await boot(dataDir);
      const probe = await f.app.inject({ method: "GET", url: `${f.path}/conversation`, headers });
      expect(probe.statusCode, probe.body).toBe(200);
      expect(probe.json()).toEqual({ ok: true, v2: true });

      let judgeCalls = 0;
      f.deps.storyJudge = {
        decide: async () => {
          judgeCalls += 1;
          return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } };
        },
      };

      await inspect(f, "t1", "lib_stretcher");

      const beforeFirst = f.calls.length;
      const first = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-1",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "工作证上写着周文英，她今晚是在这里值班吗？" },
      });
      const firstCalls = f.calls.slice(beforeFirst);
      expect(firstCalls).toHaveLength(1);
      expect(firstCalls[0]!.req.actorId).toBe("npc_closed_lin");
      expect(firstCalls[0]!.req.purpose).toBe("conversation");
      const c1 = commitOf(first);
      expect(typeof c1.sessionId).toBe("string");
      expect(c1.turn).toBe(1);
      expect(Array.isArray(c1.proposals)).toBe(true);
      expect((c1.proposals as unknown[]).length).toBeGreaterThan(0);

      const p1 = promptFor(firstCalls[0]);
      expect(p1).toContain('<player_input speaker="玩家">工作证上写着周文英，她今晚是在这里值班吗？</player_input>');
      expect(p1).toContain("林静");
      expect(p1).toContain("林晓是图书馆学生助理");
      expect(p1).not.toContain("今晚闭架库值班的是周文英");
      expect(p1).not.toContain("你私配过闭架库钥匙");
      // 核对前 withheld 是设计内状态；不在基线里锁死 lorebook/旧 premise 等已知缺陷文案。
      expect(p1).toContain("值班人的姓名和两把钥匙的去向");
      expect(judgeCalls).toBe(0);

      const v = await verify(f, {
        step: "t1", target: "npc_closed_lin",
        text: "我把工作证给你看：上面写着周文英，五十二岁，闭架库管理员。她今晚是在这里值班吗？",
        clientTurnId: "g0-a-v1",
      });
      expect(v.statusCode, v.body).toBe(200);
      expect(v.json().accepted, v.body).toBe(true);
      expect(judgeCalls).toBe(1);

      // 兼容入口 /conversation/turns 至少走一次；记录只属于本轮的新调用。
      const beforeSecond = f.calls.length;
      const second = await talkAlias(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-2",
        targetNpcId: "npc_closed_lin",
        input: "你刚才说谁值班？她今晚为什么会在这里？",
      });
      const secondCalls = f.calls.slice(beforeSecond);
      expect(secondCalls).toHaveLength(1);
      expect(secondCalls[0]!.req.actorId).toBe("npc_closed_lin");
      const c2 = commitOf(second);
      expect(c2.sessionId).toBe(c1.sessionId);
      expect(c2.turn).toBe(2);
      expect((c2.proposals as unknown[]).length).toBeGreaterThan(0);

      const p2 = promptFor(secondCalls[0]);
      // 证词交付后，实际下游上下文出现了 witnessed；上一轮玩家原话也在“更早的对话”里。
      expect(p2).toContain("你已经正式说明：周文英今晚值班");
      expect(p2).toContain("工作证上写着周文英");
      expect(p2).not.toContain("你私配过闭架库钥匙");
      expect(p2).not.toContain("法医说后脑被从后上方一击");

      // 同 clientTurnId 重放：不再调用模型，返回同一会话/同一回合。
      const beforeReplay = f.calls.length;
      const replay = await talkAlias(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-2",
        targetNpcId: "npc_closed_lin",
        input: "你刚才说谁值班？她今晚为什么会在这里？",
      });
      expect(f.calls.length).toBe(beforeReplay);
      expect(replay.map((e) => e.type)).toEqual(second.map((e) => e.type));
      expect(replay.filter((e) => e.type === "conversation.committed")).toHaveLength(1);
      const replayCommit = commitOf(replay);
      expect(replayCommit.turn).toBe(c2.turn);
      expect(replayCommit.sessionId).toBe(c1.sessionId);

      const sessionId = c2.sessionId;
      await f.app.close();
      f.restore();
      f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });

      // 重启后先重发旧 ID：必须命中持久化幂等缓存，不调用模型、不重复事件。
      const beforeRestartReplay = f.calls.length;
      const restartReplay = await talkAlias(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-2",
        targetNpcId: "npc_closed_lin",
        input: "你刚才说谁值班？她今晚为什么会在这里？",
      });
      expect(f.calls.length).toBe(beforeRestartReplay);
      expect(restartReplay.map((e) => e.type)).toEqual(second.map((e) => e.type));
      expect(restartReplay.filter((e) => e.type === "conversation.committed")).toHaveLength(1);
      const restartCommit = commitOf(restartReplay);
      expect(restartCommit.turn).toBe(c2.turn);
      expect(restartCommit.sessionId).toBe(sessionId);

      // 再发新 ID：必须复用同一会话，而不是新开 conv。
      const beforeNew = f.calls.length;
      const afterRestart = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-a-3",
        utterance: { mode: "addressed", target: "npc_closed_lin", content: "再说一次，谁值班？" },
      });
      const afterCalls = f.calls.slice(beforeNew);
      expect(afterCalls).toHaveLength(1);
      const c3 = commitOf(afterRestart);
      expect(c3.sessionId).toBe(sessionId);
      expect(c3.turn).toBe(3);
      const p3 = promptFor(afterCalls[0]);
      expect(p3).toContain("你已经正式说明：周文英今晚值班");
      expect(historyOf(p3).match(/工作证上写着周文英/g)).toHaveLength(1);
      expect(historyOf(p3).match(/你刚才说谁值班/g)).toHaveLength(1);
      expect(p3).not.toContain("法医说后脑被从后上方一击");
    } finally {
      if (f) {
        await f.app.close();
        f.restore();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("G0 基线②：t3 食堂同场、私语/公开投递、陈默核对与重启", () => {
  it("每轮只看新调用；私语先确认玩家投递非空；t3 用自然追问；重启复用会话", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-g0-b-"));
    let fakeNow = Date.now();
    const timeSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const advance = () => { fakeNow += 31_000; };
    let f: Fixture | undefined;
    try {
      f = await boot(dataDir);
      f.deps.storyJudge = acceptJudge();

      await inspect(f, "t1", "lib_stretcher");
      let v = await verify(f, {
        step: "t1", target: "npc_closed_lin",
        text: "我把工作证给你看：上面写着周文英，五十二岁，闭架库管理员。她今晚是在这里值班吗？",
        clientTurnId: "g0-b-t1",
      });
      expect(v.json().accepted, v.body).toBe(true);

      await inspect(f, "t2", "lib_keyboard");
      v = await verify(f, {
        step: "t2", target: "npc_closed_lin",
        text: "钥匙板上少了一个闭架库备用钥匙的钩子，另一把钥匙在古籍部。案发时段有没有人用过那把钥匙？",
        clientTurnId: "g0-b-t2",
      });
      expect(v.json().accepted, v.body).toBe(true);

      await move(f, "loc_canteen");
      const state = await f.deps.store.snapshot(f.roomId);
      expect(state.room.scene.presentIds).toEqual(expect.arrayContaining(["npc_closed_ma", "npc_closed_jin", f.actorId]));
      expect(state.entities[f.actorId]?.attrs.story_step).toBe("t3");

      const whisperText = "17:25 是你拿我的卡从侧门进去的吗？进去做什么？";
      const beforeWhisper = f.calls.length;
      const whisper = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-w",
        utterance: {
          mode: "whisper", target: "npc_closed_ma", content: whisperText, action: "压低声音",
        },
      });
      expect(commitOf(whisper)).toBeTruthy();
      const whisperCalls = f.calls.slice(beforeWhisper);
      expect(new Set(whisperCalls.map((c) => c.req.actorId))).toEqual(new Set(["npc_closed_ma", "npc_closed_jin"]));
      const maWhisper = promptFor(whisperCalls.find((c) => c.req.actorId === "npc_closed_ma"));
      const jinWhisper = promptFor(whisperCalls.find((c) => c.req.actorId === "npc_closed_jin"));
      expect(maWhisper).toContain(whisperText);
      expect(maWhisper).toContain("玩家 → 你");
      expect(jinWhisper).not.toContain(whisperText);
      expect(jinWhisper).toContain("你是旁听");

      // 玩家投递先断言非空且含自己的发言，再断言只投给自己。
      const currentActorId = f.actorId;
      const playerWhisper = whisper
        .filter((e) => e.type === "conversation.utterance")
        .map((e) => e.data.delivery as Record<string, unknown>);
      expect(playerWhisper.length).toBeGreaterThan(0);
      expect(playerWhisper.some((d) => d.content === whisperText)).toBe(true);
      expect(playerWhisper.every((d) => d.to === currentActorId)).toBe(true);

      const publicText = "大家听我说，17:25 有人用我的卡进了侧门。";
      const beforePublic = f.calls.length;
      advance(); // 生产 TalkBudget 的 30s 最短回信间隔：不绕过，只推进测试时钟。
      const publicEvents = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-pub",
        utterance: { mode: "broadcast", content: publicText },
      });
      expect(commitOf(publicEvents)).toBeTruthy();
      const publicCalls = f.calls.slice(beforePublic);
      expect(publicCalls).toHaveLength(2);
      expect(promptFor(publicCalls.find((c) => c.req.actorId === "npc_closed_ma"))).toContain(publicText);
      expect(promptFor(publicCalls.find((c) => c.req.actorId === "npc_closed_jin"))).toContain(publicText);
      expect(promptFor(publicCalls.find((c) => c.req.actorId === "npc_closed_jin"))).not.toContain("我借你的卡进了侧门");

      // t3 用自然追问，不把尚未揭晓的“复本”写进问题。
      v = await verify(f, {
        step: "t3", target: "npc_closed_ma",
        text: "17:25 刷我校园卡的是同宿舍学生助理陈默。你是不是借了我的卡从侧门进去的？进去做什么？",
        clientTurnId: "g0-b-t3",
      });
      expect(v.statusCode, v.body).toBe(200);
      expect(v.json().accepted, v.body).toBe(true);

      advance();
      const beforeAfter = f.calls.length;
      const after = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-after",
        utterance: { mode: "broadcast", content: "陈默，你刚才说进去做什么？" },
      });
      const afterCalls = f.calls.slice(beforeAfter);
      expect(afterCalls).toHaveLength(2);
      const maAfter = promptFor(afterCalls.find((c) => c.req.actorId === "npc_closed_ma"));
      const jinAfter = promptFor(afterCalls.find((c) => c.req.actorId === "npc_closed_jin"));
      expect(maAfter).toContain("我借你的卡进了侧门");
      expect(jinAfter).not.toContain("我借你的卡进了侧门");
      expect(jinAfter).not.toContain("你借了林晓的校园卡");
      expect(maAfter).not.toContain("法医说后脑被从后上方一击");
      const sessionId = commitOf(after).sessionId;

      await f.app.close();
      f.restore();
      f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
      f.deps.storyJudge = acceptJudge();

      const beforeRestarted = f.calls.length;
      const restarted = await talk(f, {
        actorId: f.actorId,
        clientTurnId: "g0-b-restart",
        utterance: { mode: "broadcast", content: "陈默，你再确认一次刚才说的。" },
      });
      const restartedCalls = f.calls.slice(beforeRestarted);
      expect(restartedCalls).toHaveLength(2);
      expect(commitOf(restarted).sessionId).toBe(sessionId);
      expect(promptFor(restartedCalls.find((c) => c.req.actorId === "npc_closed_ma"))).toContain("我借你的卡进了侧门");
      const maHistory = historyOf(promptFor(restartedCalls.find((c) => c.req.actorId === "npc_closed_ma")));
      const jinHistory = historyOf(promptFor(restartedCalls.find((c) => c.req.actorId === "npc_closed_jin")));
      expect(maHistory.split(whisperText)).toHaveLength(2);
      expect(jinHistory).not.toContain(whisperText);
      for (const history of [maHistory, jinHistory]) expect(history.split(publicText)).toHaveLength(2);
    } finally {
      timeSpy.mockRestore();
      if (f) {
        await f.app.close();
        f.restore();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * C1 最小验证：用 tasks.json 明确给出的两条玩家核对结果（t1 钥匙去向 / t4 法医结论），
 * 走真实 FileStore + HTTP/SSE + 生产 NpcAgent，捕获**实际发出去**的 prompt；
 * 不断言模型台词、不预设答案，只断言授权事实按已提交事件/完成步骤出现，且其他角色不越权。
 */
describe("C1 事实视图：法医结论与钥匙去向按角色/证据状态/seq 选择", () => {
  async function unlock(f: Fixture, step: string, propId: string | undefined, text: string, turnId: string): Promise<void> {
    const task = closedTasks.find((entry) => entry.id === step)!;
    await move(f, task.doneAtLoc);
    if (propId) await inspect(f, step, propId);
    const res = await verify(f, { step: step, target: task.doneOnTalk, text, clientTurnId: turnId });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().accepted, res.body).toBe(true);
  }

  it("核对前无结论；t1/t4 核对后各只有当事人拿到结论；重启不复活旧判断、玩家猜测保留归属", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-c1-facts-"));
    let f: Fixture | undefined;
    let fakeNow = Date.now();
    const timeSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const advance = () => { fakeNow += 31_000; }; // 生产 TalkBudget 的 30s 最短回信间隔：只推进测试时钟，不绕过预算
    try {
      f = await boot(dataDir);
      f.deps.storyJudge = acceptJudge();

      // 核对前（刑警在场）：法医结论只能以“尚未核对”出现，不当成已确认事实。
      await move(f, "loc_health");
      advance();
      const before = await talk(f, { actorId: f.actorId, clientTurnId: "c1-before", utterance: { mode: "broadcast", content: "门锁和钥匙对不上，法医怎么判断？" } });
      expect(commitOf(before).turn).toBe(1);
      const beforeCalls = f.calls.filter((c) => c.req.purpose === "conversation");
      expect(beforeCalls).toHaveLength(1);
      const baiBefore = promptFor(beforeCalls[0]);
      expect(baiBefore).toContain("法医结论尚未正式核对");
      expect(baiBefore).not.toContain("后脑被从后上方一击，几秒内失去意识");
      expect(baiBefore).not.toContain("闭架库只有两把钥匙，一把在她身上，一把在古籍部");

      // 推进 t1-t4；每条结论都来自 tasks.json 已明确的 gateReply/reveal。
      await move(f, "loc_library");
      await inspect(f, "t1", "lib_stretcher");
      const v1 = await verify(f, { step: "t1", target: "npc_closed_lin", text: "工作证上是周文英，她今晚值班吗？", clientTurnId: "c1-t1" });
      expect(v1.statusCode, v1.body).toBe(200);
      expect(v1.json().accepted, v1.body).toBe(true);
      await unlock(f, "t2", "lib_keyboard", "另一把在古籍部，那把钥匙不该在案发时段被用。", "c1-t2");
      await unlock(f, "t3", undefined, "陈默借我的卡进侧门拿复本，17:50 已回宿舍。", "c1-t3");
      // t4：门锁线索在图书馆，核对点在校医院——先回图书馆 inspect，再去校医院 verify。
      await move(f, "loc_library");
      await inspect(f, "t4", "lib_doorlock");
      await move(f, "loc_health");
      const v4 = await verify(f, {
        step: "t4", target: "npc_closed_bai", clientTurnId: "c1-t4",
        text: "门锁有新鲜黄铜划痕，周文英口袋里那把是书柜钥匙。法医说后脑从后上方一击，几秒失去意识，她不可能自己锁门。",
      });
      expect(v4.statusCode, v4.body).toBe(200);
      expect(v4.json().accepted, v4.body).toBe(true);

      // 林静在场（loc_library）：t1 证词已进入她的 witnessed；但她没有法医结论（角色隔离）。
      await move(f, "loc_library");
      advance();
      const linTurn = await talk(f, { actorId: f.actorId, clientTurnId: "c1-lin", utterance: { mode: "broadcast", content: "两把钥匙去了哪里？法医怎么说？" } });
      const linCall = f.calls.filter((c) => c.req.purpose === "conversation").at(-1)!;
      expect(linCall.req.actorId).toBe("npc_closed_lin");
      const linPrompt = promptFor(linCall);
      expect(linPrompt).toContain("周文英今晚值班。闭架库只有两把钥匙，一把在她身上，一把在古籍部。");
      expect(linPrompt).not.toContain("后脑被从后上方一击，几秒内失去意识");
      // 过时判断按完成步骤撤销：t1 后不再扣着“值班/钥匙去向”，t4 后不再说“门可能从里面锁着”。
      expect(linPrompt).not.toContain("值班人的姓名和两把钥匙的去向");
      expect(linPrompt).not.toContain("现场初步判断（未经证实）");
      expect(commitOf(linTurn).turn).toBeGreaterThan(0);

      // 刑警在场（loc_health）：t4 核对后法医结论成为已确认事实；但他没有林静的钥匙证词。
      await move(f, "loc_health");
      advance();
      const afterTurn = await talk(f, { actorId: f.actorId, clientTurnId: "c1-after", utterance: { mode: "broadcast", content: "法医结论是什么？" } });
      const baiCall = f.calls.filter((c) => c.req.purpose === "conversation").at(-1)!;
      expect(baiCall.req.actorId).toBe("npc_closed_bai");
      const baiAfter = promptFor(baiCall);
      expect(baiAfter).toContain("后脑被从后上方一击，几秒内失去意识");
      expect(baiAfter).not.toContain("法医结论尚未正式核对");
      expect(baiAfter).not.toContain("周文英今晚值班。闭架库只有两把钥匙，一把在她身上，一把在古籍部。");
      // 玩家原始猜测仍按说话人保留在“更早的对话”，没有被伪装成 NPC 事实。
      const baiHistory = historyOf(baiAfter);
      expect(baiHistory).toContain("门锁和钥匙对不上，法医怎么判断？");
      expect(baiHistory).toContain('speaker="玩家"');

      // 重启：已提交证词与证据状态不变，旧判断不复活；同 ID 重放不产生新调用。
      const sessionId = String(commitOf(afterTurn).sessionId);
      await f.app.close();
      f.restore();
      f = await boot(dataDir, { roomId: f.roomId, actorId: f.actorId });
      advance();
      const restartTurn = await talk(f, { actorId: f.actorId, clientTurnId: "c1-restart", utterance: { mode: "broadcast", content: "法医结论再说一次？" } });
      expect(commitOf(restartTurn).sessionId).toBe(sessionId);
      const restartCall = f.calls.filter((c) => c.req.purpose === "conversation").at(-1)!;
      expect(promptFor(restartCall)).toContain("后脑被从后上方一击，几秒内失去意识");
      const beforeReplay = f.calls.length;
      const replay = await talk(f, { actorId: f.actorId, clientTurnId: "c1-restart", utterance: { mode: "broadcast", content: "法医结论再说一次？" } });
      expect(f.calls.length).toBe(beforeReplay);
      expect(replay.filter((e) => e.type === "conversation.committed")).toHaveLength(1);
    } finally {
      timeSpy.mockRestore();
      if (f) {
        await f.app.close().catch(() => {});
        f.restore();
      }
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});
