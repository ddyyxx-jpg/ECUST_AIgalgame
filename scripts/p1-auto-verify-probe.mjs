#!/usr/bin/env node
/**
 * P1-1/P1-2/P1-3 修复前后的真实链路小探针（不是验收门禁，只是证据）：
 *
 * 用 createApp + 真 HTTP/SSE + 真文件存档跑一次定向发言，把同一批 SSE 事件同时喂给
 * - 旧规则（修复前 App.tsx 的判定：committed && 回显正文全等 + 任何 NPC 台词）
 * - 新规则（reduceTurnTrace + decideAutoVerify）
 * 打印两者的结论差异，作为“修复前会误推进 / 修复后不推进”的对照证据。
 *
 * 用法：node --import tsx scripts/p1-auto-verify-probe.mjs
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";
import { decideAutoVerify, expectedUtteranceId, initialTurnTrace, reduceTurnTrace } from "../apps/web/src/turn-trace.ts";

process.env.GALGAME_GOSSIP_SCAN_MS = "0";
process.env.GALGAME_CONVERSATION_TICK_MS = "0";

const headers = { origin: "https://galgame.test", "x-user-id": "u_p1_probe" };
const LIN = "npc_closed_lin";
/** 每个 NPC 的固定模型返回；null = 沉默。 */
let replies = new Map();

function fixture(actorId) {
  const plan = replies.get(actorId);
  if (!plan) return { raw: JSON.stringify({ kind: "silent", reason: "probe_silent" }), model: "fixture", latencyMs: 0 };
  const obj = {
    kind: "speak",
    utterance: { mode: "addressed", target: plan.target, content: plan.content, action: plan.action ?? "把声音压低" },
  };
  return { raw: JSON.stringify(obj), json: obj, model: "fixture", latencyMs: 0, usage: { promptTokens: 1, completionTokens: 1, calls: 1 } };
}

function parseSse(body) {
  const events = [];
  for (const block of body.split("\n\n")) {
    if (!block.trim()) continue;
    const type = /^event: (.+)$/m.exec(block)?.[1];
    const raw = /^data: (.+)$/m.exec(block)?.[1];
    if (!type || !raw) continue;
    events.push({ type, data: JSON.parse(raw) });
  }
  return events;
}

/** 修复前 App.tsx 的判定：只看自己的回显正文全等 + committed。 */
function legacyDecision(events, actorId, sentContent) {
  let committed = false;
  let echoedEqual = false;
  let anyNpcSpeech = false;
  for (const ev of events) {
    if (ev.type === "conversation.committed") committed = true;
    if (ev.type !== "conversation.utterance") continue;
    const d = ev.data.delivery;
    if (d.to === actorId && d.speaker === actorId) echoedEqual = d.content === sentContent;
    if (d.speaker !== actorId) anyNpcSpeech = true;
  }
  return { autoVerify: committed && echoedEqual, committed, echoedEqual, anyNpcSpeech };
}

function newDecision(events, actorId, draft, clientTurnId) {
  // SSE 的 data 就是完整 ConversationEvent（含 type），这里直接用；不能拿 {type,data} 包装去喂 reducer
  const trace = events.reduce((state, ev) => reduceTurnTrace(state, ev.data, actorId), initialTurnTrace());
  // 本轮回显 ID 由服务端按 clientTurnId 派生（routes.ts:741/1028）
  return { ...decideAutoVerify(trace, actorId, draft, expectedUtteranceId(clientTurnId)), trace };
}

async function main() {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p1-probe-"));
  const deps = await createApp({
    port: 0,
    host: "127.0.0.1",
    dataDir,
    contentDir: "content",
    adminToken: "probe-admin",
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  const sw = deps.settings.sw;
  sw.chat = async (req) => fixture(req.actorId);
  deps.storyJudge = { async decide() { return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } }; } };

  const app = Fastify();
  registerRoutes(app, deps);
  const roomRes = await app.inject({
    method: "POST", url: "/api/v1/rooms", headers,
    payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
  });
  if (roomRes.statusCode !== 200) throw new Error(roomRes.body);
  const { roomId, actorId } = roomRes.json();
  const base = `/api/v1/rooms/${roomId}`;
  const state = await deps.store.snapshot(roomId);
  const present = state.room.scene.presentIds;
  console.log("[state] actorId=", actorId);
  console.log("[state] presentIds=", present);
  for (const id of present) {
    const e = state.entities[id];
    console.log(`[state] ${id} kind=${e?.kind} name=${e?.name} knows_name=${String(e?.attrs?.knows_name)}`);
  }
  const npcNames = Object.values(state.entities).filter((e) => e.kind === "npc").map((e) => e.name);
  console.log("[state] all npc names=", npcNames);

  const inspect = await app.inject({ method: "POST", url: `${base}/story/inspect`, headers, payload: { step: "t1", propId: "lib_stretcher" } });
  console.log("[story] inspect t1 lib_stretcher:", inspect.statusCode, inspect.body.slice(0, 160));
  const view = await app.inject({ method: "GET", url: `${base}/story`, headers });
  const viewJson = view.json();
  console.log("[story] verify=", JSON.stringify(viewJson.investigation?.verify));

  async function talk(clientTurnId, content, planByActor) {
    replies = new Map(Object.entries(planByActor));
    const res = await app.inject({
      method: "POST", url: `${base}/conversation`, headers,
      payload: { actorId, clientTurnId, utterance: { mode: "addressed", target: LIN, content } },
    });
    if (res.statusCode !== 200) throw new Error(`conversation ${res.statusCode}: ${res.body.slice(0, 300)}`);
    const events = parseSse(res.body);
    const deliveries = events.filter((e) => e.type === "conversation.utterance").map((e) => e.data.delivery);
    const commit = events.find((e) => e.type === "conversation.committed")?.data;
    console.log(`\n=== ${clientTurnId} ===`);
    console.log("[sse] deliveries=", JSON.stringify(deliveries.map((d) => ({ to: d.to, speaker: d.speaker, target: d.target, utteranceId: d.utteranceId, channels: d.channels, content: d.content })), null, 0));
    console.log("[sse] committed=", Boolean(commit), "outcomes=", JSON.stringify(commit?.outcomes));
    const draft = { mode: "addressed", target: LIN, content };
    console.log("[verdict] legacy=", JSON.stringify(legacyDecision(events, actorId, content)));
    const nd = newDecision(events, actorId, draft, clientTurnId);
    console.log("[verdict] new=", JSON.stringify({ autoVerify: nd.autoVerify, reason: nd.reason, utteranceId: nd.utteranceId, replyUtteranceId: nd.replyUtteranceId }));
    return { events, draft, nd };
  }

  // A：正常的定向发言 + 目标 NPC 回复（玩家正文里带未认识 NPC 的真名 → 回显被脱敏）
  await talk("probe-a", "我去找陈默确认一下工作证上周文英的事，她今晚是在这里值班吗？", {
    [LIN]: { target: actorId, content: "陈默那孩子今晚没来，值班的不是他。" },
  });

  // B：目标 NPC 沉默（旧规则仍判“成功”，修复前就会误推进）
  await talk("probe-b", "我把工作证给你看：上面写着周文英，五十二岁。她今晚是在这里值班吗？", {});

  // C：只有非目标 NPC 说话（目标沉默）
  await talk("probe-c", "你刚才说的是谁？", { npc_closed_ma: { target: actorId, content: "我不知道。" } });

  // D：同一 clientTurnId 重放（断流重试的服务端行为）：不得重复调模型、不得重复推进
  const before = deps.conversation.host.exportSessions(roomId);
  const replay = await app.inject({
    method: "POST", url: `${base}/conversation`, headers,
    payload: { actorId, clientTurnId: "probe-a", utterance: { mode: "addressed", target: LIN, content: "我去找陈默确认一下工作证上周文英的事，她今晚是在这里值班吗？" } },
  });
  const replayEvents = parseSse(replay.body);
  const replayDeliveries = replayEvents.filter((e) => e.type === "conversation.utterance").map((e) => e.data.delivery);
  console.log("\n=== replay probe-a ===");
  console.log("[sse] deliveries=", replayDeliveries.length, "types=", replayEvents.map((e) => e.type).join(","));
  const rd = newDecision(replayEvents, actorId, { mode: "addressed", target: LIN, content: "我去找陈默确认一下工作证上周文英的事，她今晚是在这里值班吗？" }, "probe-a");
  console.log("[verdict] replay new=", JSON.stringify({ autoVerify: rd.autoVerify, reason: rd.reason, utteranceId: rd.utteranceId }));
  const after = deps.conversation.host.exportSessions(roomId);
  const turnBefore = before.sessions?.[0]?.turn;
  const turnAfter = after.sessions?.[0]?.turn;
  console.log("[replay] session turn before/after =", turnBefore, "/", turnAfter);

  await app.close();
  await rm(dataDir, { recursive: true, force: true });
}

await main();
