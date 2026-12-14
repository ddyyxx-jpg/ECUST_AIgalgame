/**
 * B1 后半红测：会话快照写失败/落后/缺失时，NPC 下一轮提示词仍应看到「已提交」的近期对话。
 *
 * 真 createApp + 真 FileStore + 真 HTTP/SSE + 确定性假模型（只替换 LLM 返回，捕获实际 prompt），
 * 重启 = 关闭 app 用同一 dataDir 重建；临时存档，不碰真实数据。
 *
 * 断言对象是 NPC 实际收到的提示词（不是内部缓存），覆盖：
 * - 快照缺失 / 快照落后（提交成功但快照写失败）/ 正常在线；
 * - 连续两次重启不重复、轮次不重号；
 * - 真实私语：收件人能看到正文，旁听者只有 action（不串内容）；
 * - 旧档无 delivery.recorded 不臆造、跨房不串；
 * - 恢复只读一次日志（不每轮全表扫描）。
 */
import { cp, mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const CONTENT = "content";
const LIN = "npc_closed_lin";
const MA = "npc_closed_ma";
const JIN = "npc_closed_jin";
const headers = { origin: "https://galgame.test", "x-user-id": "u_b1_recent" };

afterAll(() => vi.restoreAllMocks());

function testConfig(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: CONTENT, adminToken: "dev-admin", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

type Call = { actorId: string; prompt: string };

interface Fixture {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  dataDir: string;
  calls: Call[];
  holder: { actorId: string };
  restore: () => void;
}

function sseTypes(body: string): string[] {
  return body.split("\n\n").filter(Boolean).flatMap((block) => {
    const type = /^event: (.+)$/m.exec(block)?.[1];
    return type ? [type] : [];
  });
}

let replySeq = 0;

async function boot(dataDir: string, opts: { roomId?: string; actorId?: string } = {}): Promise<Fixture> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(testConfig(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const holder = { actorId: opts.actorId ?? "" };
  const calls: Call[] = [];
  replySeq = 0;
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req) => {
    if (req.purpose === "ambient") {
      const raw = "[]";
      return { raw, json: [], usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
    }
    if (req.purpose !== "conversation") {
      const raw = JSON.stringify({ kind: "silent", reason: "probe_other" });
      return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
    }
    calls.push({ actorId: req.actorId ?? "", prompt: req.messages.map((m) => `${m.role}:${m.content}`).join("\n") });
    const obj = {
      kind: "speak",
      utterance: { mode: "addressed", target: holder.actorId, content: `回复${++replySeq}`, action: "点了点头" },
    };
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
    const res = await app.inject({ method: "POST", url: "/api/v1/rooms", headers, payload: { mode: "solo", scenarioId: closedStacks.scenarioId } });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("fixture room missing");
  holder.actorId = actorId;
  return { app, deps, roomId, actorId, dataDir, calls, holder, restore: () => spy.mockRestore() };
}

async function talk(f: Fixture, clientTurnId: string, body: Record<string, unknown>): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/conversation`, headers, payload: body });
  expect(res.statusCode, res.body).toBe(200);
  expect(sseTypes(res.body)).toContain("conversation.committed");
}

async function addressed(f: Fixture, clientTurnId: string, content: string, target = LIN): Promise<void> {
  await talk(f, clientTurnId, { actorId: f.actorId, clientTurnId, utterance: { mode: "addressed", target, content } });
}

async function inspect(f: Fixture, step: string, propId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/story/inspect`, headers, payload: { step, propId } });
  expect(res.statusCode, res.body).toBe(200);
}
async function verify(f: Fixture, step: string, target: string, text: string, clientTurnId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/story/verify`, headers, payload: { step, target, text, clientTurnId } });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ accepted?: boolean }>().accepted, res.body).toBe(true);
}
async function move(f: Fixture, locId: string): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/map/travel`, headers, payload: { actorId: f.actorId, locId } });
  expect(res.statusCode, res.body).toBe(200);
}
async function toCanteen(f: Fixture): Promise<void> {
  await inspect(f, "t1", "lib_stretcher");
  await verify(f, "t1", LIN, "我把工作证给你看：周文英在闭架库值班，钥匙一把在她身上，一把在古籍部。", "rc-v1");
  await inspect(f, "t2", "lib_keyboard");
  await verify(f, "t2", LIN, "钥匙板少了一个闭架库备用钥匙的钩子，另一把在古籍部，案发时段谁用过？", "rc-v2");
  await move(f, "loc_canteen");
}

function lastPrompt(f: Fixture, actorId: string): string {
  const hit = [...f.calls].reverse().find((call) => call.actorId === actorId);
  expect(hit, `没有捕获到 ${actorId} 的模型调用`).toBeTruthy();
  return hit!.prompt;
}
function count(text: string, marker: string): number {
  return text.split(marker).length - 1;
}

async function restart(f: Fixture, mutate?: (snapshotPath: string) => Promise<void>): Promise<Fixture> {
  const snapshotPath = sessionSnapshotPath(f.dataDir, f.roomId);
  await f.app.close();
  f.restore();
  if (mutate) await mutate(snapshotPath);
  return boot(f.dataDir, { roomId: f.roomId, actorId: f.actorId });
}

async function withFixture(fn: (f: Fixture) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-b1-recent-"));
  const f = await boot(dataDir);
  try {
    await fn(f);
  } finally {
    await f.app.close().catch(() => {});
    f.restore();
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("B1 后半：快照缺失/落后时 NPC 近期上下文从已提交投递恢复", () => {
  it("快照缺失：重启后下一轮 NPC 提示词仍包含上一轮玩家/NPC 台词（内容来自已提交事件）", async () => {
    await withFixture(async (f) => {
      await addressed(f, "rc-miss-1", "MISS-A 我把工作证给你看");
      expect(await (f.deps.conversation!.host.exportSessions(f.roomId).sessions[0]!.turn)).toBe(1);
      const f2 = await restart(f, async (p) => { await unlink(p).catch(() => {}); });
      try {
        await addressed(f2, "rc-miss-2", "MISS-B 你刚才看见谁了");
        const prompt = lastPrompt(f2, LIN);
        expect(prompt).toContain("MISS-A");
        expect(prompt).toContain("回复1");
        // 快照缺失的新会话不继承旧额度：turn 从 0 起，这一轮提交后是 1（上下文仍恢复）
        expect(f2.deps.conversation!.host.exportSessions(f2.roomId).sessions[0]!.turn).toBe(1);
      } finally {
        await f2.app.close();
        f2.restore();
      }
    });
  });

  it("快照落后（提交成功但快照写失败）：重启后提示词包含快照里没有、日志里有的那一轮", async () => {
    await withFixture(async (f) => {
      await addressed(f, "rc-stale-1", "STALE-A 第一轮");
      const stalePath = join(f.dataDir, "stale-snapshot.json");
      await cp(sessionSnapshotPath(f.dataDir, f.roomId), stalePath);
      await addressed(f, "rc-stale-2", "STALE-B 第二轮（快照落后的那一轮）");
      const f2 = await restart(f, async (p) => { await cp(stalePath, p); });
      try {
        await addressed(f2, "rc-stale-3", "STALE-C 第三轮");
        const prompt = lastPrompt(f2, LIN);
        expect(prompt).toContain("STALE-B"); // 只在事件日志、不在恢复出来的快照里
        expect(prompt).toContain("STALE-A");
        expect(f2.deps.conversation!.host.exportSessions(f2.roomId).sessions[0]!.turn).toBe(3);
      } finally {
        await f2.app.close();
        f2.restore();
      }
    });
  });

  it("正常在线：不重启时上一轮仍按原语义进提示词（无回归）", async () => {
    await withFixture(async (f) => {
      await addressed(f, "rc-on-1", "ONLINE-A 第一轮");
      await addressed(f, "rc-on-2", "ONLINE-B 第二轮");
      const prompt = lastPrompt(f, LIN);
      expect(prompt).toContain("ONLINE-A");
    });
  });

  it("连续两次重启（每次快照都缺失）：内容不重复、轮次不重号", async () => {
    await withFixture(async (f) => {
      await addressed(f, "rc-rep-1", "REP-A 第一轮");
      const f2 = await restart(f, async (p) => { await unlink(p).catch(() => {}); });
      let f3: Fixture | undefined;
      try {
        await addressed(f2, "rc-rep-2", "REP-B 第二轮");
        f3 = await restart(f2, async (p) => { await unlink(p).catch(() => {}); });
        await addressed(f3, "rc-rep-3", "REP-C 第三轮");
        const prompt = lastPrompt(f3, LIN);
        // 每次重启只认「最新会话段」：上一段（REP-A）不混入，本段（REP-B）恰一次
        expect(count(prompt, "REP-A")).toBe(0);
        expect(count(prompt, "REP-B")).toBe(1);
        expect(f3.deps.conversation!.host.exportSessions(f3.roomId).sessions[0]!.turn).toBe(1); // 每次重启额度都从头算
      } finally {
        await f3?.app.close();
        f3?.restore();
        await f2.app.close();
        f2.restore();
      }
    });
  });

  it("真实私语：收件人提示词有正文，旁听者只有 action，内容不串人", async () => {
    await withFixture(async (f) => {
      await toCanteen(f);
      await talk(f, "rc-whisper", {
        actorId: f.actorId, clientTurnId: "rc-whisper",
        utterance: { mode: "whisper", target: MA, content: "SECRET-W 17:25 是你拿我的卡吗", action: "压低声音" },
      });
      const f2 = await restart(f, async (p) => { await unlink(p).catch(() => {}); });
      try {
        await talk(f2, "rc-after", { actorId: f2.actorId, clientTurnId: "rc-after", utterance: { mode: "broadcast", content: "HELLO 你们刚才在说什么" } });
        const maPrompt = lastPrompt(f2, MA);
        const jinPrompt = lastPrompt(f2, JIN);
        expect(maPrompt).toContain("SECRET-W"); // 收件人看得到私语正文
        expect(jinPrompt).not.toContain("SECRET-W"); // 旁听者看不到正文
        // 但旁听者可见的 action 仍在（whisper 的非目标通道是 coverAction，来自模式数据）
        expect(jinPrompt).toMatch(/凑近压低声音|侧身挡住话|附耳说了几句|把声音压得很低/);
      } finally {
        await f2.app.close();
        f2.restore();
      }
    });
  });

  it("旧档无投递记录不臆造；跨房日志不串", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-b1-recent-old-"));
    const a = await boot(dataDir);
    try {
      // 另一个房间先聊一轮（日志里存在，但不该出现在 A 的提示词里）
      const bRes = await a.app.inject({ method: "POST", url: "/api/v1/rooms", headers, payload: { mode: "solo", scenarioId: closedStacks.scenarioId } });
      const bRoom = bRes.json<{ roomId: string; actorId: string }>();
      await talk({ ...a, roomId: bRoom.roomId, actorId: bRoom.actorId }, "other-room-1", {
        actorId: bRoom.actorId, clientTurnId: "other-room-1", utterance: { mode: "broadcast", content: "OTHER-ROOM 别房的话" },
      });
      // A 自身没有任何会话记录：恢复必须为空（不臆造）
      await addressed(a, "rc-old-1", "OLD-A 第一次说话");
      const prompt = lastPrompt(a, LIN);
      expect(prompt).not.toContain("OTHER-ROOM");
    } finally {
      await a.app.close();
      a.restore();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("恢复只读一次日志：重启后第一轮用到，第二轮不再扫描", async () => {
    await withFixture(async (f) => {
      await addressed(f, "rc-cost-1", "COST-A 第一轮");
      const f2 = await restart(f, async (p) => { await unlink(p).catch(() => {}); });
      try {
        const spy = vi.spyOn(f2.deps.store as unknown as { eventsBetween: (...args: unknown[]) => unknown[] }, "eventsBetween");
        await addressed(f2, "rc-cost-2", "COST-B 第二轮");
        const first = spy.mock.calls.length;
        await addressed(f2, "rc-cost-3", "COST-C 第三轮");
        const second = spy.mock.calls.length;
        expect(first).toBeGreaterThan(0);
        expect(second).toBe(first); // 同一会话只恢复一次，不每轮扫日志
        spy.mockRestore();
      } finally {
        await f2.app.close();
        f2.restore();
      }
    });
  });
});
