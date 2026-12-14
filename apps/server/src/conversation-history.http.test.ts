/**
 * B1 红测先行：刷新/重启后玩家可见的 v2 历史必须从「已提交事件」恢复。
 *
 * 现状（基线 35c3962）：v2 回合只写 proposals，逐收件者的 Delivery 只存在进程内投影 /
 * 会话快照里；`GET /conversation/history` 不存在 → 刷新后旧私语全丢。
 *
 * 本文件断言的是最终行为（先红后绿）：
 * - 玩家只能拿回「to === 自己」的投递（发件人/收件人/旁听各看各的，不串人）；
 * - 顺序与 SSE 一致、同一条只出现一次；
 * - 跨房隔离；重启后仍在；删掉会话快照也能恢复（证明真源是事件日志，不是快照）；
 * - 没有已提交记录的旧房间返回空，不猜私语。
 */
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";

const CONTENT = "content";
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
  userId: string;
  headers: Record<string, string>;
  calls: { actorId: string }[];
  plan: { current: Plan };
  dataDir: string;
  restore: () => void;
}

const USER = "u_b1_history";
const headers = { origin: "https://galgame.test", "x-user-id": USER };

async function boot(dataDir: string, opts: { roomId?: string; actorId?: string } = {}): Promise<Fixture> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(testConfig(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const plan = { current: {} as Plan };
  const holder = { actorId: opts.actorId ?? "" };
  const calls: { actorId: string }[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req) => {
    const actorId = req.actorId ?? "";
    calls.push({ actorId });
    const next = plan.current[actorId];
    const obj =
      next === "silent" || next === undefined
        ? { kind: "silent", reason: "probe_silent" }
        : next === "think"
          ? { kind: "think", mental: { thought: "先看着。", salience: 2 } }
          : { kind: "speak", utterance: { mode: "addressed", target: next.target ?? holder.actorId, content: next.content, action: "把声音压低" } };
    const raw = JSON.stringify(obj);
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  });
  deps.storyJudge = {
    decide: async () => ({ answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } }),
  };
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
  return { app, deps, roomId, actorId, userId: USER, headers, calls, plan, dataDir, restore: () => spy.mockRestore() };
}

async function talk(f: Fixture, clientTurnId: string, payload: Record<string, unknown>): Promise<Sse[]> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/conversation`, headers, payload });
  expect(res.statusCode, res.body).toBe(200);
  return sse(res.body);
}

async function history(f: Fixture, actorId = f.actorId): Promise<{ statusCode: number; body: string; json: () => Record<string, unknown> }> {
  const res = await f.app.inject({
    method: "GET", url: `/api/v1/rooms/${f.roomId}/conversation/history?actorId=${encodeURIComponent(actorId)}`, headers,
  });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() };
}

async function inspect(f: Fixture, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/story/inspect`, headers, payload: { step, propId } });
  expect(res.statusCode, res.body).toBe(200);
}

async function verify(f: Fixture, step: string, target: string, text: string, clientTurnId: string): Promise<void> {
  const res = await f.app.inject({
    method: "POST", url: `/api/v1/rooms/${f.roomId}/story/verify`, headers,
    payload: { step, target, text, clientTurnId },
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ accepted?: boolean }>().accepted, res.body).toBe(true);
}

async function move(f: Fixture, locId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/map/travel`, headers, payload: { actorId: f.actorId, locId } });
  expect(res.statusCode, res.body).toBe(200);
}

async function toCanteen(f: Fixture): Promise<void> {
  await inspect(f, "t1", "lib_stretcher");
  await verify(f, "t1", LIN, "我把工作证给你看：上面写着周文英，她在闭架库值班，钥匙一把在她身上，一把在古籍部。", "b1-v1");
  await inspect(f, "t2", "lib_keyboard");
  await verify(f, "t2", LIN, "钥匙板上少了一个闭架库备用钥匙的钩子，另一把钥匙在古籍部，案发时段谁用过？", "b1-v2");
  await move(f, "loc_canteen");
}

type HistoryTurn = { sessionId: string; turn: number; deliveries: Record<string, unknown>[] };

function turnsOf(body: Record<string, unknown>): HistoryTurn[] {
  const turns = body.turns;
  expect(Array.isArray(turns), JSON.stringify(body)).toBe(true);
  return turns as HistoryTurn[];
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-b1-history-"));
  const f = await boot(dataDir);
  try {
    await fn(f);
  } finally {
    await f.app.close();
    f.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("B1 刷新/重启后的 v2 历史恢复", () => {
  it("定向对话后：玩家历史里有自己的话和目标 NPC 的回复，各只一次、顺序正确", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      const said = "我把工作证给你看，她今晚是在这里值班吗？";
      f.plan.current = { [LIN]: { target: f.actorId, content: "值班的人已经死了。" } };
      await talk(f, "b1-a", { actorId: f.actorId, clientTurnId: "b1-a", utterance: { mode: "addressed", target: LIN, content: said } });

      const h = await history(f);
      expect(h.statusCode, h.body).toBe(200);
      const turns = turnsOf(h.json());
      expect(turns.length).toBe(1);
      const rows = turns[0]!.deliveries;
      // 只包含玩家自己收件的那几条
      expect(rows.every((d) => d.to === f.actorId)).toBe(true);
      const contents = rows.map((d) => String(d.content ?? ""));
      // 玩家的话（可能被脱敏）+ 目标 NPC 的回复各一次；顺序：先是自己的，再是回复
      expect(contents.filter((c) => c.length > 0).length).toBe(2);
      const speakers = rows.map((d) => d.speaker);
      expect(speakers).toEqual([f.actorId, LIN]);
      expect(JSON.stringify(rows).match(new RegExp(escaped(said), "g"))?.length).toBe(1);
    });
  });

  it("多人私语：玩家只拿回自己那条投递，旁观者内容不串人；发件/收件/旁听口径各自独立", async () => {
    await withFixture(async (f) => {
      await toCanteen(f);
      const whisper = "17:25 是你拿我的卡从侧门进去的吗？";
      f.plan.current = {
        [MA]: { target: f.actorId, content: "不是我，那天我在食堂。" },
        // 旁观者有一句公开的台词：玩家能听到（因为它被投给在场的人），
        // 但玩家历史里绝不能出现只属于别人的私语投递。
        "npc_closed_jin": { target: undefined, content: "后厨今晚加班。" },
      };
      await talk(f, "b1-whisper", {
        actorId: f.actorId, clientTurnId: "b1-whisper",
        utterance: { mode: "whisper", target: MA, content: whisper, action: "压低声音" },
      });
      const h = await history(f);
      expect(h.statusCode, h.body).toBe(200);
      const rows = turnsOf(h.json()).flatMap((t) => t.deliveries);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((d) => d.to === f.actorId)).toBe(true);
      // 玩家的私语原文（或其脱敏版本）在历史里恰好一次
      expect(rows.filter((d) => d.speaker === f.actorId && d.utteranceId === "utt_b1-whisper")).toHaveLength(1);
      // 只给旁听者的 action 通道没有 content，也不能出现「别人说的是否收到」的私语正文
      expect(JSON.stringify(rows)).not.toContain("我说过我没有");
    });
  });

  it("跨房隔离：另一房间的历史里没有本房间的台词", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      f.plan.current = { [LIN]: { target: f.actorId, content: "别问了。" } };
      await talk(f, "b1-room1", { actorId: f.actorId, clientTurnId: "b1-room1", utterance: { mode: "addressed", target: LIN, content: "房间一的暗号" } });
      const h1 = await history(f);
      expect(turnsOf(h1.json()).length).toBe(1);

      const res = await f.app.inject({
        method: "POST", url: "/api/v1/rooms", headers,
        payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
      });
      expect(res.statusCode, res.body).toBe(200);
      const other = res.json<{ roomId: string; actorId: string }>();
      const h2 = await f.app.inject({
        method: "GET", url: `/api/v1/rooms/${other.roomId}/conversation/history?actorId=${encodeURIComponent(other.actorId)}`, headers,
      });
      expect(h2.statusCode, h2.body).toBe(200);
      expect(JSON.stringify(h2.json())).not.toContain("房间一的暗号");
    });
  });

  it("重启后仍在；删掉会话快照也一样（真源是已提交事件，不是快照）", async () => {
    await withFixture(async (f) => {
      await inspect(f, "t1", "lib_stretcher");
      f.plan.current = { [LIN]: { target: f.actorId, content: "值班的人已经死了。" } };
      await talk(f, "b1-restart", { actorId: f.actorId, clientTurnId: "b1-restart", utterance: { mode: "addressed", target: LIN, content: "重启前的暗号" } });
      const before = turnsOf((await history(f)).json());
      expect(before.length).toBe(1);

      await f.app.close();
      f.restore();
      // 模拟"提交成功后快照写失败/丢失"：删掉会话快照，再重启。
      await unlink(sessionSnapshotPath(f.dataDir, f.roomId)).catch(() => {});
      const again = await boot(f.dataDir, { roomId: f.roomId, actorId: f.actorId });
      try {
        const res = await again.app.inject({
          method: "GET", url: `/api/v1/rooms/${again.roomId}/conversation/history?actorId=${encodeURIComponent(again.actorId)}`, headers,
        });
        expect(res.statusCode, res.body).toBe(200);
        const turns = turnsOf(res.json());
        expect(turns.length).toBe(1);
        expect(JSON.stringify(turns)).toContain("重启前的暗号");
      } finally {
        await again.app.close();
        again.restore();
      }
    });
  });

  it("没有已提交记录的旧房间返回空，不猜私语", async () => {
    await withFixture(async (f) => {
      const h = await history(f);
      expect(h.statusCode, h.body).toBe(200);
      expect(turnsOf(h.json())).toEqual([]);
    });
  });
});

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
