#!/usr/bin/env node
/**
 * D2 窗口③ 的真实崩溃夹具：模型已返回、尚未落盘时进程被杀。
 *
 * 真实 createApp + 真实 FileStore；judge 返回 accept 后立刻置崩溃标志，
 * 下一次 `store.append`（即 Arbiter 落盘那一批）直接 exit(137)——不是抛普通异常，
 * 是真正的进程退出，模拟「判定调用完成、本地提交前崩溃」。
 *
 * 用法：node --import tsx scripts/d2-crash-child.ts <dataDir> <infoPath>
 * 输出：<infoPath> 写入 { roomId, actorId, payload } 供父进程恢复后重试。
 */
import { writeFile } from "node:fs/promises";
import Fastify from "fastify";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";

const dataDir = process.argv[2]!;
const infoPath = process.argv[3]!;
const headers = { origin: "https://galgame.test", "x-user-id": "u_d2" };

const deps = await createApp({
  port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "d2",
  trustUserHeader: true,
  llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
  audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
});
let crashNextAppend = false;
deps.storyJudge = {
  async decide() {
    // 判定已经完成（外部调用发生过），紧接着的落盘会“崩溃”
    crashNextAppend = true;
    return { answers: { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 1, grounded: 1 } };
  },
};
const store = deps.store as unknown as {
  append: (roomId: string, envs: unknown[]) => unknown;
};
const originalAppend = store.append.bind(store);
store.append = (roomId: string, envs: unknown[]) => {
  if (crashNextAppend && Array.isArray(envs) && envs.some((env) => (env as { type?: string }).type === "decision.recorded")) {
    process.exit(137);
  }
  return originalAppend(roomId, envs);
};

const app = Fastify();
registerRoutes(app, deps);
const opened = await app.inject({
  method: "POST", url: "/api/v1/rooms", headers,
  payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
});
if (opened.statusCode !== 200) throw new Error(opened.body);
const { roomId, actorId } = opened.json<{ roomId: string; actorId: string }>();
const path = `/api/v1/rooms/${roomId}`;
const inspected = await app.inject({
  method: "POST", url: `${path}/story/inspect`, headers,
  payload: { step: "t1", propId: "lib_stretcher" },
});
if (inspected.statusCode !== 200) throw new Error(inspected.body);
const payload = {
  step: "t1",
  target: "npc_closed_lin",
  text: "D2-CRASH 工作证上写着周文英，她今晚在闭架库值班；闭架库只有两把钥匙，一把在她身上，一把在古籍部。",
  clientTurnId: "d2-window3",
};
await writeFile(infoPath, JSON.stringify({ roomId, actorId, payload }), "utf8");
// 这一请求会在 judge 返回后、Arbiter 落盘时被杀
await app.inject({ method: "POST", url: `${path}/story/verify`, headers, payload });
// 不应到这里
process.exit(0);
