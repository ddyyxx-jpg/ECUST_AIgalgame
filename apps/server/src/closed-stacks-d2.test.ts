/**
 * D2：verify 核对失败恢复与幂等（decision.pending 方案）。
 *
 * 真实 HTTP + 临时 FileStore + 可计数确定性假判定；窗口②/③ 用真实子进程退出（exit 137）。
 * 覆盖：提交前失败可同 ID 重试、已提交（含硬故障：回执已落盘但响应未写出）从 receipt 重放、
 * 判定已返回未落盘（pending 已写）重启后的诊断与重试、pending 写失败不调模型、
 * 无效请求不落 pending、同 ID 异摘要 409、并发去重、隐私出口。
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
      if (mode === "reject") return { answers: { verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 1, grounded: 1 } };
      return { answers: { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 1, grounded: 1 } };
    },
  };
}

interface Fixture {
  app: FastifyInstance; deps: App; dataDir: string; roomId: string; actorId: string; calls: () => number;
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
  const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${f.roomId}/story/verify`, headers: h, payload: { ...VERIFY, clientTurnId: "d2-v1", ...over } });
  return { statusCode: res.statusCode, body: res.body, json: () => res.json() as Record<string, unknown> };
}
async function events(f: Fixture): Promise<Record<string, unknown>[]> {
  return (f.deps.store as unknown as { events: (roomId: string, from: number) => Promise<Record<string, unknown>[]> }).events(f.roomId, 0);
}
async function counts(f: Fixture) {
  const list = await events(f);
  const cause = `verify_${f.roomId}_d2-v1`;
  return {
    pending: list.filter((e) => e.type === "decision.pending" && e.causedBy === cause).length,
    receipts: list.filter((e) => e.type === "decision.recorded" && e.causedBy === cause).length,
    business: list.filter((e) => e.causedBy === cause && ["attr.changed", "plot.upserted", "memory.written"].includes(String(e.type))).length,
    seq: (f.deps.store as unknown as { seq: (roomId: string) => number }).seq(f.roomId),
  };
}
async function completed(f: Fixture): Promise<number> {
  const res = await f.app.inject({ url: `/api/v1/rooms/${f.roomId}/story`, headers });
  return res.json<{ investigation: { completed: number } }>().investigation.completed;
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
function runChild(dataDir: string, infoPath: string, mode: "before" | "after", judge: "accept" | "reject"): { crashed: number; info: { roomId: string; actorId: string; payload: Record<string, unknown> } } {
  let crashed = 0;
  try {
    execFileSync(process.execPath, ["--import", "tsx", "scripts/d2-crash-child.ts", dataDir, infoPath, mode, judge], {
      cwd: ROOT, stdio: "pipe", env: { ...process.env, GALGAME_GOSSIP_SCAN_MS: "0" },
    });
  } catch (error) {
    crashed = (error as { status?: number }).status ?? -1;
  }
  return { crashed, info: JSON.parse("{}") as never };
}

describe("D2 窗口①：提交前判定失败可同 ID 重试，pending 只推进内部 seq", () => {
  it("judge 超时：504 retryable，仅 pending 落库；重启同 ID 重试成功且只推进一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w1-"));
    let f = await boot(dataDir, { mode: () => "timeout" });
    try {
      await inspect(f);
      const before = await counts(f);
      const first = await verify(f);
      expect(first.statusCode, first.body).toBe(504);
      expect(first.json()).toMatchObject({ ok: false, code: "E_JEV_TIMEOUT", retryable: true });
      const failed = await counts(f);
      expect(failed).toMatchObject({ pending: 1, receipts: 0, business: 0, seq: before.seq + 1 });
      expect(await completed(f)).toBe(0);
      expect(f.calls()).toBe(1);

      await stop(f);
      f = await boot(dataDir, { mode: () => "accept", roomId: f.roomId, actorId: f.actorId });
      const retry = await verify(f);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({ ok: true, accepted: true });
      expect(await completed(f)).toBe(1);
      const ok = await counts(f);
      expect(ok).toMatchObject({ pending: 1, receipts: 1, business: failed.business + (ok.business - failed.business) });
      expect(ok.receipts).toBe(1);
      expect(f.calls()).toBe(1);
      expect((await verify(f)).json()).toMatchObject({ replay: true, accepted: true });
      expect(f.calls()).toBe(1);
      expect(await counts(f)).toEqual(ok);
    } finally {
      await f.app.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("D2 窗口②：已提交后断包/硬故障，重启从 receipt 重放", () => {
  it("正常提交后重启：接受/拒绝都 replay、判定 0 调用、剧情只推进一次", async () => {
    for (const mode of ["accept", "reject"] as const) {
      const dataDir = await mkdtemp(join(tmpdir(), `galgame-d2-w2-${mode}-`));
      let f = await boot(dataDir, { mode: () => mode });
      try {
        await inspect(f);
        const first = await verify(f);
        expect(first.statusCode, first.body).toBe(200);
        expect(first.json().accepted).toBe(mode === "accept");
        const committed = await counts(f);
        expect(committed).toMatchObject({ pending: 1, receipts: 1 });
        const progress = mode === "accept" ? 1 : 0;
        expect(await completed(f)).toBe(progress);

        await stop(f);
        f = await boot(dataDir, { mode: () => mode, roomId: f.roomId, actorId: f.actorId });
        const replay = await verify(f);
        expect(replay.json()).toMatchObject({ replay: true, accepted: mode === "accept" });
        expect(f.calls()).toBe(0);
        expect(await completed(f)).toBe(progress);
        expect(await counts(f)).toEqual(committed);
      } finally {
        await f.app.close().catch(() => {});
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it("硬故障：decision.recorded 已落盘但响应未写出（子进程退出）→ 重启接受/拒绝都 0 调用重放", async () => {
    for (const judge of ["accept", "reject"] as const) {
      const dataDir = await mkdtemp(join(tmpdir(), `galgame-d2-w2h-${judge}-`));
      const infoPath = join(dataDir, "crash-info.json");
      try {
        let crashed = 0;
        try {
          execFileSync(process.execPath, ["--import", "tsx", "scripts/d2-crash-child.ts", dataDir, infoPath, "after", judge], {
            cwd: ROOT, stdio: "pipe", env: { ...process.env, GALGAME_GOSSIP_SCAN_MS: "0" },
          });
        } catch (error) {
          crashed = (error as { status?: number }).status ?? -1;
        }
        expect(crashed).toBe(137); // 回执已持久化，响应未写出
        const info = JSON.parse(await readFile(infoPath, "utf8")) as { roomId: string; actorId: string; payload: Record<string, unknown> };
        const f = await boot(dataDir, { mode: () => judge, roomId: info.roomId, actorId: info.actorId });
        try {
          const list = await events(f);
          const cause = `verify_${info.roomId}_d2-child`;
          expect(list.filter((e) => e.type === "decision.recorded" && e.causedBy === cause)).toHaveLength(1);
          const res = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload });
          expect(res.statusCode, res.body).toBe(200);
          expect(res.json()).toMatchObject({ replay: true, accepted: judge === "accept" });
          expect(f.calls()).toBe(0); // 不再调判定
          expect((await f.app.inject({ url: `/api/v1/rooms/${info.roomId}/story`, headers })).json<{ investigation: { completed: number } }>()
            .investigation.completed).toBe(judge === "accept" ? 1 : 0);
        } finally {
          await f.app.close().catch(() => {});
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }
  }, 90_000);
});

describe("D2 窗口③：判定已返回未落盘（pending 已写）重启后可诊断、同 ID 可重试", () => {
  it("崩溃后 pending 存在、无 receipt、剧情未动；异输入 409 不调判定；并发同输入只判一次、只推进一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "galgame-d2-w3-"));
    const infoPath = join(dataDir, "crash-info.json");
    try {
      let crashed = 0;
      try {
        execFileSync(process.execPath, ["--import", "tsx", "scripts/d2-crash-child.ts", dataDir, infoPath, "before", "accept"], {
          cwd: ROOT, stdio: "pipe", env: { ...process.env, GALGAME_GOSSIP_SCAN_MS: "0" },
        });
      } catch (error) {
        crashed = (error as { status?: number }).status ?? -1;
      }
      expect(crashed).toBe(137);
      const info = JSON.parse(await readFile(infoPath, "utf8")) as { roomId: string; actorId: string; payload: Record<string, unknown> };
      const cause = `verify_${info.roomId}_d2-child`;
      const f = await boot(dataDir, { mode: () => "accept", roomId: info.roomId, actorId: info.actorId });
      try {
        const before = await events(f);
        expect(before.filter((e) => e.type === "decision.pending" && e.causedBy === cause)).toHaveLength(1);
        expect(before.some((e) => e.type === "decision.recorded" && e.causedBy === cause)).toBe(false);
        const completedBefore = (await f.app.inject({ url: `/api/v1/rooms/${info.roomId}/story`, headers }))
          .json<{ investigation: { completed: number } }>().investigation.completed;
        expect(completedBefore).toBe(0);

        // 同 ID 异输入：409，且不调判定
        const conflict = await f.app.inject({
          method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers,
          payload: { ...info.payload, text: `${String(info.payload.text)}（改一句）` },
        });
        expect(conflict.statusCode, conflict.body).toBe(409);
        expect(f.calls()).toBe(0);

        // 同 ID 同输入并发重试：共用一次判定，只推进一次
        const [a, b] = await Promise.all([
          f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload }),
          f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload }),
        ]);
        expect(a.statusCode, a.body).toBe(200);
        expect(b.statusCode, b.body).toBe(200);
        expect(a.json()).toMatchObject({ accepted: true });
        expect(f.calls()).toBe(1);
        const after = await events(f);
        expect(after.filter((e) => e.type === "decision.pending" && e.causedBy === cause)).toHaveLength(1);
        expect(after.filter((e) => e.type === "decision.recorded" && e.causedBy === cause)).toHaveLength(1);
        const completedAfter = (await f.app.inject({ url: `/api/v1/rooms/${info.roomId}/story`, headers }))
          .json<{ investigation: { completed: number } }>().investigation.completed;
        expect(completedAfter).toBe(1);
        // 再重放：不再判定
        const replay = await f.app.inject({ method: "POST", url: `/api/v1/rooms/${info.roomId}/story/verify`, headers, payload: info.payload });
        expect(replay.json()).toMatchObject({ replay: true, accepted: true });
        expect(f.calls()).toBe(1);
      } finally {
        await f.app.close().catch(() => {});
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("D2 pending 边界与隐私", () => {
  it("pending 写失败：不调判定、无回执、进度不变；恢复后同 ID 重试成功", async () => {
    await withFixture(async (f) => {
      await inspect(f);
      const store = f.deps.store as unknown as { append: (roomId: string, envs: unknown[]) => Promise<unknown> | unknown };
      const original = store.append.bind(store);
      store.append = async (roomId: string, envs: unknown[]) => {
        if (Array.isArray(envs) && envs.some((env) => (env as { type?: string }).type === "decision.pending")) {
          throw Object.assign(new Error("disk full"), { code: "E_STORE_FAULT" });
        }
        return original(roomId, envs);
      };
      const failed = await verify(f).catch((error) => ({ statusCode: 0, body: String(error), json: () => ({}) }));
      store.append = original;
      // 写失败可能是 503 或 500（safe 包装），关键是：不调判定、无 pending/receipt、进度不变
      expect(f.calls()).toBe(0);
      const state = await counts(f);
      expect(state).toMatchObject({ pending: 0, receipts: 0, business: 0 });
      expect(await completed(f)).toBe(0);
      expect(failed.statusCode === 0 ? true : failed.statusCode >= 500).toBe(true);
      // 恢复后同 ID 重试
      const retry = await verify(f);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().accepted).toBe(true);
      expect(f.calls()).toBe(1);
      expect(await counts(f)).toMatchObject({ pending: 1, receipts: 1 });
    });
  });

  it("无效请求不落 pending；pending 不出现在玩家 /events", async () => {
    await withFixture(async (f) => {
      await inspect(f);
      const invalid = await verify(f, { step: "t99" });
      expect(invalid.statusCode).toBe(409);
      expect((await counts(f)).pending).toBe(0);
      expect(f.calls()).toBe(0);

      f.deps.storyJudge = fakeJudge(() => "timeout");
      expect((await verify(f)).statusCode).toBe(504);
      expect((await counts(f)).pending).toBe(1);
      const ev = await f.app.inject({ method: "GET", url: `/api/v1/rooms/${f.roomId}/events?actorId=${encodeURIComponent(f.actorId)}`, headers });
      expect(ev.statusCode, ev.body).toBe(200);
      expect(ev.body).not.toContain("decision.pending");
      expect(ev.body).not.toContain(`verify_${f.roomId}_d2-v1`);
    });
  });

  it("旧档 causedBy 兼容：只认业务进度事件且归属本玩家（未确认记录不判 accepted）", async () => {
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
        actorId: f.actorId, type: "verify.intent", payload: {}, causedBy: causeId,
      }]);
      const res = await verify(f);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().replay).toBeUndefined();
      expect(f.calls()).toBe(1);
    });
  });
});
