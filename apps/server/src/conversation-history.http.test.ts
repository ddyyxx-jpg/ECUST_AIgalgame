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
type Plan = Record<string, { target?: string; content: string; mode?: string; action?: string } | "silent" | "think">;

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
          : { kind: "speak", utterance: { mode: next.mode ?? "addressed", target: next.target ?? holder.actorId, content: next.content, action: next.action ?? "把声音压低" } };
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

async function history(f: Fixture, actorId = f.actorId, query = ""): Promise<{ statusCode: number; body: string; json: () => Record<string, unknown> }> {
  const qs = query || `?actorId=${encodeURIComponent(actorId)}`;
  const res = await f.app.inject({
    method: "GET", url: `/api/v1/rooms/${f.roomId}/conversation/history${qs}`, headers,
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

type HistoryTurn = { sessionId: string; turn: number; seq?: number; deliveries: Record<string, unknown>[] };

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

  it("NPC→NPC 私语：正文只在预期收件人的已提交记录里；玩家历史/事件/SSE 看不到正文，动作/通知仍在", async () => {
    await withFixture(async (f) => {
      await toCanteen(f);
      const marker = `NPC2NPC-${Date.now().toString(36)}`;
      // 真实 NPC 对另一个在场 NPC 说悄悄话（whisper 模式：目标是收件人，其他人只拿 action）
      f.plan.current = { [MA]: { mode: "whisper", target: "npc_closed_jin", content: marker, action: "凑近压低声音" } };
      const events = await talk(f, "b1-npc-whisper", {
        actorId: f.actorId, clientTurnId: "b1-npc-whisper",
        utterance: { mode: "addressed", target: MA, content: "你们俩刚才在说什么？" },
      });

      // ① 先验证原始投递确实写进了「预期收件人」的已提交记录（不是靠玩家视角猜）
      const log = f.deps.store as unknown as { events: (roomId: string, fromSeq: number, limit?: number) => Promise<Record<string, unknown>[]> };
      const all = await log.events(f.roomId, 1, 100000);
      const records = all
        .filter((env) => env.type === "delivery.recorded")
        .flatMap((env) => (env.payload as { deliveries?: Record<string, unknown>[] }).deliveries ?? []);
      const whisperRec = records.find((d) => d.utteranceId === "utt_npc_closed_ma_loc_canteen_0" && d.speaker === MA);
      expect(whisperRec, JSON.stringify(records.filter((d) => d.speaker === MA))).toBeTruthy();
      const recipientCopy = records.find((d) => d.to === "npc_closed_jin" && d.speaker === MA && String(d.content ?? "").includes(marker));
      expect(recipientCopy, "收件人（金满堂）的已提交记录里应包含私语正文").toBeTruthy();
      expect(recipientCopy!.channels).toContain("content");
      // 发件人自己知道说了什么（引擎会给说话人一份正文），但**旁听者**（既非发件也非收件）不能有正文
      const bystanderCopies = records.filter((d) => d.speaker === MA && d.to !== "npc_closed_jin" && d.to !== MA);
      expect(bystanderCopies.length).toBeGreaterThan(0);
      for (const copy of bystanderCopies) {
        expect(String(copy.content ?? "")).not.toContain(marker);
        expect(copy.channels).not.toContain("content");
      }

      // ② 玩家 /conversation/history：没有正文，但有允许的 action 投递，且只回 to=玩家
      const h = await history(f);
      expect(h.statusCode, h.body).toBe(200);
      expect(h.body).not.toContain(marker);
      const rows = turnsOf(h.json()).flatMap((t) => t.deliveries);
      expect(rows.every((d) => d.to === f.actorId)).toBe(true);
      const playerCopy = rows.find((d) => d.speaker === MA && (d.channels as string[]).includes("action"));
      expect(playerCopy, "旁听玩家应收到 action 通道（动作/神色），不是正文").toBeTruthy();

      // ③ 玩家 /events：同样没有正文，但仍能看到本人那份投递
      const eventsRes = await f.app.inject({
        method: "GET", url: `/api/v1/rooms/${f.roomId}/events?actorId=${encodeURIComponent(f.actorId)}`, headers,
      });
      expect(eventsRes.statusCode, eventsRes.body).toBe(200);
      expect(eventsRes.body).not.toContain(marker);
      expect(eventsRes.body).toContain("delivery.recorded");

      // ④ SSE（玩家视角这一轮）：没有正文
      expect(JSON.stringify(events)).not.toContain(marker);

      // ⑤ 错误身份视角：拿 NPC 的 actorId 或别的玩家 actorId 查历史/事件都必须被拒
      const asNpc = await f.app.inject({
        method: "GET", url: `/api/v1/rooms/${f.roomId}/conversation/history?actorId=${encodeURIComponent(MA)}`, headers,
      });
      expect(asNpc.statusCode).toBe(403);
      const outsider = await f.app.inject({
        method: "GET", url: `/api/v1/rooms/${f.roomId}/conversation/history?actorId=plr_someone_else`, headers,
      });
      expect(outsider.statusCode).toBe(403);
      const eventsAsNpc = await f.app.inject({
        method: "GET", url: `/api/v1/rooms/${f.roomId}/events?actorId=${encodeURIComponent(MA)}`, headers,
      });
      expect(eventsAsNpc.statusCode).toBe(403);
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

  it("日志超过两万条也只回最新的：尾部窗口取数 + lastSeq 正确 + 末尾非投递事件不遮挡", async () => {
    await withFixture(async (f) => {
      const log = f.deps.store as unknown as {
        load: (roomId: string) => Promise<number>;
        append: (roomId: string, envs: Record<string, unknown>[]) => void | Promise<void>;
      };
      const appendFiller = async (count: number, label: string): Promise<number> => {
        const last = await log.load(f.roomId);
        const envs = Array.from({ length: count }, (_, i) => ({
          v: 1, id: `filler_${label}_${i}`, roomId: f.roomId, seq: last + i + 1,
          ts: Date.now(), actorId: f.actorId, type: "note.filler", payload: { label, i },
        }));
        await log.append(f.roomId, envs);
        return log.load(f.roomId);
      };

      // 早期一轮（标记 EARLY），随后塞 >20000 条非投递事件，再写晚期一轮（标记 LATE），
      // 最后再追加几条非投递事件：端点必须仍然返回最新记录，而不是从头读到的早期数据。
      await inspect(f, "t1", "lib_stretcher");
      f.plan.current = { [LIN]: { target: f.actorId, content: "早期回复" } };
      await talk(f, "b1-edge-early", { actorId: f.actorId, clientTurnId: "b1-edge-early", utterance: { mode: "addressed", target: LIN, content: "EARLY-暗号" } });
      const seqAfterEarly = await log.load(f.roomId);
      void seqAfterEarly;
      await appendFiller(20_050, "mid");
      f.plan.current = { [LIN]: { target: f.actorId, content: "晚期回复" } };
      await talk(f, "b1-edge-late", { actorId: f.actorId, clientTurnId: "b1-edge-late", utterance: { mode: "addressed", target: LIN, content: "LATE-暗号" } });
      const seqBeforeTrailing = await log.load(f.roomId);
      await appendFiller(5, "tail");
      const finalSeq = await log.load(f.roomId);
      expect(finalSeq).toBeGreaterThan(20_000);
      expect(finalSeq).toBeGreaterThan(seqBeforeTrailing);

      const h = await history(f);
      expect(h.statusCode, h.body).toBe(200);
      const body = h.json() as { turns: HistoryTurn[]; lastSeq: number };
      const flat = turnsOf(body).flatMap((t) => t.deliveries);
      expect(JSON.stringify(flat)).toContain("LATE-暗号");
      expect(body.lastSeq).toBe(finalSeq);
      // 早期记录即使也在返回里，也不能挤掉最新一轮
      const lateRows = flat.filter((d) => String(d.content ?? "").includes("LATE-暗号"));
      expect(lateRows.length).toBeGreaterThanOrEqual(1);
    });
  });

  it("超过 5 万条稀疏非投递事件后仍能找到更早的可见记录（不重叠窗口从尾向前走）", async () => {
    await withFixture(async (f) => {
      const log = f.deps.store as unknown as {
        load: (roomId: string) => Promise<number>;
        append: (roomId: string, envs: Record<string, unknown>[]) => void | Promise<void>;
      };
      const appendFiller = async (count: number, label: string, seqStart: number): Promise<number> => {
        const envs = Array.from({ length: count }, (_, i) => ({
          v: 1, id: `filler_${label}_${i}`, roomId: f.roomId, seq: seqStart + i,
          ts: Date.now(), actorId: f.actorId, type: "note.filler", payload: { label, i },
        }));
        await log.append(f.roomId, envs);
        return log.load(f.roomId);
      };

      await inspect(f, "t1", "lib_stretcher");
      f.plan.current = { [LIN]: { target: f.actorId, content: "稀疏回复" } };
      await talk(f, "b1-sparse", { actorId: f.actorId, clientTurnId: "b1-sparse", utterance: { mode: "addressed", target: LIN, content: "SPARSE-暗号" } });
      // 一条可见记录之后堆 55,000 条非投递事件（超过旧的 50,000 上限），再补几条尾部无关事件
      const afterTurn = await log.load(f.roomId);
      await appendFiller(5, "gap", afterTurn + 1);
      const gapEnd = await log.load(f.roomId);
      await appendFiller(55_000, "sparse", gapEnd + 1);
      const finalSeq = await log.load(f.roomId);
      expect(finalSeq).toBeGreaterThan(55_000);

      const h = await history(f, undefined, "?limit=1");
      expect(h.statusCode, h.body).toBe(200);
      const body = h.json() as { turns: HistoryTurn[]; lastSeq: number };
      const flat = turnsOf(body).flatMap((t) => t.deliveries);
      expect(JSON.stringify(flat)).toContain("SPARSE-暗号");
      expect(body.turns).toHaveLength(1);
      expect(body.lastSeq).toBe(finalSeq);
    });
  });

  it("快照丢失后新发言不会串到旧记录：新旧两轮各自独立、不重复", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-b1-lost-"));
    try {
      const first = await boot(dataDir);
      let roomId = first.roomId;
      let actorId = first.actorId;
      try {
        await inspect(first, "t1", "lib_stretcher");
        first.plan.current = { [LIN]: { target: first.actorId, content: "旧回复" } };
        await talk(first, "b1-old", { actorId: first.actorId, clientTurnId: "b1-old", utterance: { mode: "addressed", target: LIN, content: "OLD-暗号" } });
      } finally {
        await first.app.close();
        first.restore();
      }
      // 快照丢失后重启：会话重新开一个（新 sessionId、turn 从 1 起），但事件日志里的旧记录还在
      await unlink(sessionSnapshotPath(dataDir, roomId)).catch(() => {});
      const again = await boot(dataDir, { roomId, actorId });
      try {
        again.plan.current = { [LIN]: { target: again.actorId, content: "新回复" } };
        await talk(again, "b1-new", { actorId: again.actorId, clientTurnId: "b1-new", utterance: { mode: "addressed", target: LIN, content: "NEW-暗号" } });
        roomId = again.roomId;
        actorId = again.actorId;
        const h = await again.app.inject({
          method: "GET", url: `/api/v1/rooms/${roomId}/conversation/history?actorId=${encodeURIComponent(actorId)}`, headers,
        });
        expect(h.statusCode, h.body).toBe(200);
        const turns = turnsOf(h.json());
        const flat = turns.flatMap((t) => t.deliveries);
        expect(JSON.stringify(flat)).toContain("OLD-暗号");
        expect(JSON.stringify(flat)).toContain("NEW-暗号");
        // 每个标记只出现一次；两轮会话 id 可能因快照丢失而重号（都从 conv_1 起），
        // 但事件 seq 是持久递增的，能区分这两轮。
        for (const marker of ["OLD-暗号", "NEW-暗号"]) {
          expect(flat.filter((d) => String(d.content ?? "").includes(marker))).toHaveLength(1);
        }
        const seqs = turns.map((t) => t.seq ?? -1);
        expect(new Set(seqs).size).toBe(2);
        expect(turns.some((t) => t.sessionId === turns[0]!.sessionId)).toBe(true); // 允许重号
        expect(seqs[1]!).toBeGreaterThan(seqs[0]!);
      } finally {
        await again.app.close();
        again.restore();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

function escaped(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
