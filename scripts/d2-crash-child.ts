#!/usr/bin/env node
/**
 * D2 真实崩溃夹具（窗口②/③）：
 * - before：judge 返回后、decision.recorded 落盘前 exit(137)（pending 已落库）；
 * - after：decision.recorded 已持久化、HTTP 响应写出前 exit(137)。
 * 两种模式都起真实 Fastify（127.0.0.1 随机端口）：
 * - before 由子进程自己 inject 触发（父端只读 info）；
 * - after 等待父端用 HTTP 发 verify，父端会看到连接在响应前断开。
 * 用法：node --import tsx scripts/d2-crash-child.ts <dataDir> <infoPath> <before|after> <accept|reject>
 */
import { writeFile } from "node:fs/promises";
import Fastify from "fastify";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";

const dataDir = process.argv[2]!;
const infoPath = process.argv[3]!;
const mode = (process.argv[4] ?? "before") as "before" | "after";
const judgeMode = (process.argv[5] ?? "accept") as "accept" | "reject";
const headers = { origin: "https://galgame.test", "x-user-id": "u_d2" };

const deps = await createApp({
  port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "d2",
  trustUserHeader: true,
  llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
  audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
});
let judgeDone = false;
deps.storyJudge = {
  async decide() {
    judgeDone = true;
    if (judgeMode === "reject") {
      return { answers: { verdict: { choice: "reject", probabilities: { accept: 0 } }, complete: 1, grounded: 1 } };
    }
    return { answers: { verdict: { choice: "accept", probabilities: { accept: 0.99 } }, complete: 1, grounded: 1 } };
  },
};
const store = deps.store as unknown as {
  append: (roomId: string, envs: unknown[]) => unknown | Promise<unknown>;
};
const originalAppend = store.append.bind(store);
const has = (envs: unknown[], type: string) =>
  Array.isArray(envs) && envs.some((env) => (env as { type?: string }).type === type);
if (mode === "before") {
  store.append = (roomId: string, envs: unknown[]) => {
    if (judgeDone && has(envs, "decision.recorded")) process.exit(137);
    return originalAppend(roomId, envs);
  };
} else {
  store.append = async (roomId: string, envs: unknown[]) => {
    const result = await originalAppend(roomId, envs);
    // 回执已持久化；在 HTTP 响应写出前直接退出
    if (judgeDone && has(envs, "decision.recorded")) process.exit(137);
    return result;
  };
}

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
  text: "D2 工作证上写着周文英，她今晚在闭架库值班；闭架库只有两把钥匙，一把在她身上，一把在古籍部。",
  clientTurnId: "d2-child",
};
const address = await app.listen({ port: 0, host: "127.0.0.1" });
await writeFile(infoPath, JSON.stringify({ roomId, actorId, payload, mode, judgeMode, baseUrl: address }), "utf8");
if (mode === "before") {
  // 子进程自己触发；会在 decision.recorded 落盘前 exit(137)
  await app.inject({ method: "POST", url: `${path}/story/verify`, headers, payload });
  process.exit(0);
}
// after：等待父端真实 HTTP 请求；append 包装会在回执落盘后 exit(137)
