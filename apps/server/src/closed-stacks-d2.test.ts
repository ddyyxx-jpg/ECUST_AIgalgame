/**
 * D2：verify 核对失败恢复与幂等（真实 HTTP + 临时 FileStore + 可计数确定性假判定）。
 *
 * 三个窗口：
 * ① 提交前确定失败（judge 超时）→ 可同 ID 安全重试、不固化为剧情拒绝；
 * ② 已提交后回包中断（重启）→ 同 ID 重试从 receipt 恢复，接受/拒绝都不再调判定、剧情只推进一次；
 * ③ 模型已返回、尚未落盘突然退出（真实子进程 exit(137)）→ 重启后的现状与缺口记录
 *    （当前无“未确认”持久标记，重试会再次调用判定；剧情不会重复推进、外部调用不承诺恰一次）。
 *
 * 另有：同 ID 异输入 409、身份隔离 403、旧档 events.some(causedBy) 兼容分支。
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, describe, expect, it, vi } from "vitest";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { registerRoutes } from "./routes.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const headers = { origin: "https://galgame.test", "x-user-id": "u_d2" };
const VERIFY = {
  step: "t1",
  target: "npc_closed_lin",
  text: "D2 工作证上写着周文英，她今晚在闭架库值班；闭架库只有两把钥匙，一把在她身上，一把在古籍部。",
};

afterAll(() => vi.restoreAllMocks());

type Mode = "accept" | "reject" | "timeout";
function fakeJudge(getMode: () => Mode) {
  let calls = 0;
  return {
    get calls() { return calls; },
    async decide() {
      calls += 1;
      const mode = getMode();
      if (mode === "timeout") throw Object.assign(new Error("timeout"), { kind: "timeout" });
      if (mode === "reject") {
        return { answers: { verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 1, grounded: 1 } };
      }
      return { answers: { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 1, grounded: 1 } };
    },
  };
}

interface Fixture {
  app: FastifyInstance;
  deps: App;
  dataDir: string;
  roomId: string;
  actorId: string;
  calls: () => number;
}

function cfg(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "d2", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

async function boot(dataDir: string, opts: { mode?: () => Mode; roomId?: string; actorId?: string } = {}): Promise<Fixture> {
  const deps = await createApp(cfg(dataDir));
  const judge = fakeJudge(opts.mode ?? (() => "accept"));
  deps.storyJudge = judge;
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = opts.roomId;
  let actorId = opts.actorId;
  if (!roomId) {
    const res = await app.inject({ method: "POST", url: "/api/v1/rooms", headers, payload: { mode: "solo", scenarioId: closedStacks.scenarioId } });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  return { app, deps, dataDir, roomId, actorId, calls: () => judge.calls };
}

async function inspect(f: Fixture): Promise<void> {
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/story/inspect`, headers, payload: { step: "t1", propId: "lib_stretcher" } });
  expect(res.statusCode, res.body).toBe(200);
}
async function verify(f: Fixture, over: Record<string, unknown> = {}, h: Record<string, string> = headers) {
  const res = await f.app.inject({
    method: "POST", url: `/api/v1/rooms/${f.roomId}/story/verify`, headers: h,
    payload: { ...VERIFY, clientTurnId: "d2-v1", ...over },
  });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}
async function events(f: Fixture): Promise<Record<string, unknown>[]> {
  return (f.deps.store as unknown as { events: (roomId: string, from: number) => Promise<Record<string, unknown>[]> })
    .events(f.roomId, 0);
}
async function counts(f: Fixture) {
  const list = await events(f);
  const cause = `verify_${f.roomId}_d2-v1`;
  return {
    receipts: list.filter((e) => e.type === "decision.recorded" && e.causedBy === cause).length,
    verifyMemoryWrites: list.filter((e) => e.type === "memory.written" && e.causedBy === cause).length,
    seq: (f.deps.store as unknown as { seq: (roomId: string) => number }).seq(f.roomId),
    total: list.length,
  };
}
async function completed(f: Fixture): Promise<number> {
  const view = await f.app.inject({ url: `/api/v1/rooms/${f.roomId}/story`, headers });
  return view.json<{ investigation: { completed: number } }>().investigation.completed;
}
async function stop(f: Fixture): Promise<void> {
  await f.app.close();
  (f.deps as unknown as { ambient?: { stop?: () => void } }).ambient?.stop?.();
}

async function withFixture(fn: (f: Fixture, dataDir: string) => Promise<void>, opts: { mode?: () => Mode } = {}): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-"));
  const f = await boot(dataDir, opts);
  try {
    await fn(f, dataDir);
  } finally {
    await f.app.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("D2 窗口①：提交前判定失败可同 ID 安全重试，不固化为剧情拒绝", () => {
  it("judge 超时：504 retryable、无 receipt/无进度变化；重启后同 ID 重试成功且只推进一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w1-"));
    let f = await boot(dataDir, { mode: () => "timeout" });
    try {
      await inspect(f);
      const before = await counts(f);
      const first = await verify(f);
      expect(first.statusCode).toBe(504);
      expect(first.json()).toMatchObject({ ok: false, code: "E_JEV_TIMEOUT", retryable: true });
      const afterFail = await counts(f);
      expect(afterFail.receipts).toBe(0); // 失败不落任何判定回执
      expect(afterFail.seq).toBe(before.seq);
      expect(await completed(f)).toBe(0);
      expect(f.calls()).toBe(1);

      // 重启（真实 FileStore 边界）后用 accept 重试同 ID
      await stop(f);
      f = await boot(dataDir, { mode: () => "accept", roomId: f.roomId, actorId: f.actorId });
      const retry = await verify(f);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({ ok: true, accepted: true });
      expect(await completed(f)).toBe(1);
      const ok1 = await counts(f);
      expect(ok1.receipts).toBe(1);
      expect(f.calls()).toBe(1);
      // 再次同 ID：从 receipt 重放，不再调判定
      const replay = await verify(f);
      expect(replay.json()).toMatchObject({ replay: true, accepted: true });
      expect(f.calls()).toBe(1);
      expect(await counts(f)).toMatchObject({ receipts: ok1.receipts, verifyMemoryWrites: ok1.verifyMemoryWrites, seq: ok1.seq });
    } finally {
      await f.app.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("D2 窗口②：已提交后回包中断，重启后从 receipt 恢复（接受/拒绝都不再调判定）", () => {
  it("接受路径：重启同 ID 重试 replay accepted=true，判定 0 调用、剧情只推进一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w2a-"));
    let f = await boot(dataDir, { mode: () => "accept" });
    try {
      await inspect(f);
      const first = await verify(f);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json().accepted).toBe(true);
      const committed = await counts(f);
      expect(committed.receipts).toBe(1);
      expect(await completed(f)).toBe(1);

      await stop(f);
      f = await boot(dataDir, { mode: () => "accept", roomId: f.roomId, actorId: f.actorId });
      const replay = await verify(f);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toMatchObject({ replay: true, accepted: true });
      expect(f.calls()).toBe(0); // 判定没有再次被调用
      expect(await completed(f)).toBe(1);
      const after = await counts(f);
      expect(after).toMatchObject({ receipts: committed.receipts, verifyMemoryWrites: committed.verifyMemoryWrites, seq: committed.seq });
    } finally {
      await f.app.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("拒绝路径：重启 replay accepted=false，判定 0 调用、进度不变、不伪造接受", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w2r-"));
    let f = await boot(dataDir, { mode: () => "reject" });
    try {
      await inspect(f);
      const first = await verify(f);
      expect(first.statusCode, first.body).toBe(200);
      expect(first.json()).toMatchObject({ accepted: false });
      const committed = await counts(f);
      expect(committed.receipts).toBe(1);
      expect(await completed(f)).toBe(0);

      await stop(f);
      f = await boot(dataDir, { mode: () => "reject", roomId: f.roomId, actorId: f.actorId });
      const replay = await verify(f);
      expect(replay.json()).toMatchObject({ replay: true, accepted: false });
      expect(f.calls()).toBe(0);
      expect(await completed(f)).toBe(0);
      expect(await counts(f)).toMatchObject({ receipts: committed.receipts, seq: committed.seq });
    } finally {
      await f.app.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("D2 兼容与隔离：同 ID 异输入、身份隔离、旧档 causedBy 分支", () => {
  it("同 ID 异输入重启后仍 409；其他账号同 ID 403；不改进度", async () => {
    await withFixture(async (f) => {
      await inspect(f);
      expect((await verify(f)).statusCode).toBe(200);
      const conflict = await verify(f, { text: "换一句内容" });
      expect(conflict.statusCode).toBe(409);
      const outsider = await verify(f, {}, { ...headers, "x-user-id": "u_d2_outsider" });
      expect(outsider.statusCode).toBe(403);
      expect(await completed(f)).toBe(1);
    });
  });

  it("旧档：只有 causedBy 事件、没有 decision.recorded 时按兼容分支返回 replay accepted（不再调判定）", async () => {
    await withFixture(async (f) => {
      await inspect(f);
      const causeId = `verify_${f.roomId}_d2-v1`;
      const current = await (f.deps.store as unknown as { load: (roomId: string) => Promise<number> }).load(f.roomId);
      const applied = await f.deps.arbiter!.apply(f.roomId, [
        { op: "memory.write", args: { ownerId: f.actorId, content: "旧档核对已提交", tags: ["dialogue"], salience: 60, visibility: "public" }, reason: "old verify", by: "dialogue.speak" },
      ], { v: 1, id: causeId, roomId: f.roomId, seq: current + 1, ts: 1, actorId: f.actorId, type: "tick", payload: {} }, { expectedSeq: current });
      expect(applied.ok, JSON.stringify(applied)).toBe(true);
      const compat = await verify(f);
      expect(compat.statusCode, compat.body).toBe(200);
      expect(compat.json()).toMatchObject({ replay: true, accepted: true });
      expect(f.calls()).toBe(0);
    });
  });
});

describe("D2 窗口③：判定已返回但落盘前崩溃（真实子进程退出）", () => {
  it("崩溃后重启：状态未推进、无回执、无“未确认”标记（缺口）；重试会再判定且只推进一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w3-"));
    const infoPath = join(dataDir, "crash-info.json");
    let crashed = 0;
    try {
      execFileSync(process.execPath, ["--import", "tsx", "scripts/d2-crash-child.ts", dataDir, infoPath], {
        cwd: ROOT, stdio: "pipe", env: { ...process.env, GALGAME_GOSSIP_SCAN_MS: "0" },
      });
    } catch (error) {
      crashed = (error as { status?: number }).status ?? -1;
    }
    expect(crashed).toBe(137); // 真进程退出，不是普通异常
    const info = JSON.parse(await readFile(infoPath, "utf8")) as { roomId: string; actorId: string; payload: Record<string, unknown> };

    let f: Fixture | undefined;
    try {
      // 重启后的确定状态：判定未落盘 → 没有回执、没有进度；也没有任何“未确认”持久标记
      f = await boot(dataDir, { mode: () => "accept", roomId: info.roomId, actorId: info.actorId });
      const beforeRetry = await events(f);
      const cause = `verify_${info.roomId}_d2-window3`;
      expect(beforeRetry.some((e) => e.type === "decision.recorded" && e.causedBy === cause)).toBe(false);
      expect(beforeRetry.some((e) => /pending|unconfirmed/i.test(String(e.type)))).toBe(false);
      expect(await completed(f)).toBe(0);

      // 同 ID 重试：现状是“重新判定并提交一次”（外部调用可能重复，剧情只推进一次）
      const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, accepted: true });
      expect(f.calls()).toBe(1); // 父进程这次调用了 1 次（子进程崩溃前也调用过 1 次 → 外部共 2 次，不承诺恰一次）
      expect(await completed(f)).toBe(1);
      const after = await events(f);
      expect(after.filter((e) => e.type === "decision.recorded" && e.causedBy === cause)).toHaveLength(1);
      // 同一请求再重放：不再判定
      const replay = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload });
      expect(replay.json()).toMatchObject({ replay: true, accepted: true });
      expect(f.calls()).toBe(1);
    } finally {
      await f?.app.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("D2 未确认记录不得误判 accepted", () => {
  it("只有 causedBy、没有业务进度事件的记录（未确认/内部标记）→ 不返回 replay accepted，走正常判定", async () => {
    await withFixture(async (f) => {
      await inspect(f);
      const causeId = `verify_${f.roomId}_d2-v1`;
      const store = f.deps.store as unknown as {
        load: (roomId: string) => Promise<number>;
        append: (roomId: string, envs: unknown[]) => void | Promise<void>;
      };
      const last = await store.load(f.roomId);
      await store.append(f.roomId, [{
        v: 1, id: "evt_unconfirmed", roomId: f.roomId, seq: last + 1, ts: 1,
        actorId: f.actorId, type: "verify.intent", payload: { request: "x", digest: "y" }, causedBy: causeId,
      }]);
      const res = await verify(f);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().accepted).toBe(true);
      expect(res.json().replay).toBeUndefined(); // 不是兼容重放，而是真的判定了一次
      expect(f.calls()).toBe(1);
    });
  });

  it.fails("期望：判定已返回但未落盘的崩溃能被重启识别为“未确认”（需新增持久标记，待最小方案批准）", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w3b-"));
    const infoPath = join(dataDir, "crash-info.json");
    try {
      let crashed = 0;
      try {
        execFileSync(process.execPath, ["--import", "tsx", "scripts/d2-crash-child.ts", dataDir, infoPath], {
          cwd: ROOT, stdio: "pipe", env: { ...process.env, GALGAME_GOSSIP_SCAN_MS: "0" },
        });
      } catch (error) {
        crashed = (error as { status?: number }).status ?? -1;
      }
      expect(crashed).toBe(137);
      const info = JSON.parse(await readFile(infoPath, "utf8")) as { roomId: string; actorId: string };
      const f = await boot(dataDir, { mode: () => "accept", roomId: info.roomId, actorId: info.actorId });
      try {
        const before = await events(f);
        // 期望有“已受理但结果未确认”的持久标记；现状没有（这是待批准的最小方案要补的）
        expect(before.some((e) => /pending|unconfirmed/i.test(String(e.type)))).toBe(true);
      } finally {
        await f.app.close().catch(() => {});
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
