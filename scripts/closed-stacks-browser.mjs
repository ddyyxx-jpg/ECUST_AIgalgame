#!/usr/bin/env node
/**
 * 《闭架》浏览器 E2E 验收脚本（PR #168 / HEAD 5c412c8）。
 *
 * 真实链路：Fastify 真应用（createApp + registerRoutes + 真 HTTP/SSE + 真文件存档）
 *          + Vite dev server + playwright-core（本机 Edge channel）
 *          + 固定模型桩（只替换外部 LLM 返回，不碰引擎/事件日志）。
 *
 * 覆盖（计划 §2.2）：
 *   1) police / principal / broker / keep 四结局：各自独立新房、15 步全走完（不写档跳关）；
 *   2) A1 定向交谈：固定模型分别返回旧格式称呼（如 target:"林晓"）与真实 target ID，
 *      断言玩家 SSE 与界面各收到一次、target 被解析成真实 actorId、不误投；
 *   3) 旁听者收不到私语：食堂场景（马骁 + 金满堂在场）由真实会话数据逐收件者断言；
 *   4) 刷新续玩：page.reload() 后进度 x/15 与历史一致；
 *   5) 重启恢复：关闭 Fastify/Vite，用同一 dataDir 重建应用与 dev server（同一端口），
 *      再用原房间继续，进度/历史/会话快照一致；
 *   6) 全程 pageerror 为空、接口/SSE 无 5xx，记录 decisions 调用次数与断言值。
 *
 * 用法（从 review 根目录）：
 *   $env:NODE_PATH='F:\AIgame\e2e-tools\node_modules'
 *   node --import tsx scripts/closed-stacks-browser.mjs
 *
 * 可选环境变量：E2E_RUN_ID（默认 20261213-t1）、E2E_OUT_DIR、BROWSER_CHANNEL。
 * 输出：F:\AIgame\e2e-runs\<runId>\（截图 / run.json / errors.json）+ data/ 存档副本。
 */
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createServer } from "vite";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";

// ---------------------------------------------------------------- 确定性环境
// 关掉与验收无关的后台定时器：gossip 扫描、插话超时 recovery。ambient 由模型桩返回 []。
process.env.GALGAME_GOSSIP_SCAN_MS = "0";
process.env.GALGAME_CONVERSATION_TICK_MS = "0";

const RUN_ID = process.env.E2E_RUN_ID ?? "20261213-t1";
const OUT_DIR = resolve(process.env.E2E_OUT_DIR ?? join(process.cwd(), "..", "e2e-runs", RUN_ID));
const DATA_DIR = join(OUT_DIR, "data");
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5173);
const VIEWPORT = { width: 1500, height: 960 };
const ENDINGS = ["police", "principal", "broker", "keep"];

const startedAt = new Date();
const failures = [];
const consoleErrors = [];
const pageErrors = [];
const http4xx = [];
const http5xx = [];

let decisions = 0;
/** 当前固定模型桩的“谁在回复谁”。null = 所有 NPC 都沉默。 */
let replyFixture = null;
const llmCalls = [];

function loadPlaywright() {
  try {
    return createRequire(import.meta.url)("playwright-core");
  } catch {
    // NODE_PATH 未设置时回退到 e2e-tools 的绝对路径（不下载浏览器）
    const base = resolve(process.cwd(), "..", "e2e-tools", "package.json");
    return createRequire(base)("playwright-core");
  }
}
const { chromium } = loadPlaywright();

const fixtureResult = (obj) => ({
  raw: JSON.stringify(obj),
  json: obj,
  model: "fixture",
  latencyMs: 0,
  usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
});

/**
 * 只替换外部模型返回。purpose=conversation 时按 replyFixture 回复；其余一律安全降级：
 * - ambient：[]（不产气泡，避免影响画面与断言）
 * - 其他：silent（closed-stacks 验收不依赖 v1 /turns）。
 */
function installModelFixture(deps) {
  deps.storyJudge = {
    async decide() {
      decisions += 1;
      return { answers: { verdict: "accept", complete: 1 } };
    },
  };
  deps.settings.sw.chat = async (req) => {
    llmCalls.push({ purpose: req.purpose ?? "", actorId: req.actorId ?? "" });
    if (req.purpose === "conversation") {
      const fixture = replyFixture;
      if (fixture && req.actorId === fixture.actorId) {
        return fixtureResult({
          kind: "speak",
          utterance: {
            mode: fixture.mode ?? "whisper",
            target: fixture.target,
            content: fixture.content,
            action: fixture.action ?? "压低声音",
          },
        });
      }
      return fixtureResult({ kind: "silent", reason: "no_speech" });
    }
    if (req.purpose === "ambient") return fixtureResult([]);
    return fixtureResult({ kind: "silent", reason: "no_speech" });
  };
}

// ---------------------------------------------------------------- 应用 / 静态服务
let app;
let deps;
let web;
let webUrl = "";
let apiUrl = "";
let apiPort = 0;

async function bootApp(port = 0) {
  const created = await createApp({
    port: 0,
    host: "127.0.0.1",
    dataDir: DATA_DIR,
    contentDir: "content",
    adminToken: crypto.randomUUID(),
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  installModelFixture(created);
  const server = Fastify({ forceCloseConnections: true });
  registerRoutes(server, created);
  const address = await server.listen({ port, host: "127.0.0.1" });
  return { server, created, address, port: Number(new URL(address).port) };
}

async function bootWeb(target) {
  const server = await createServer({
    root: "apps/web",
    configFile: false,
    logLevel: "error",
    server: { host: "127.0.0.1", port: WEB_PORT, strictPort: true, proxy: { "/api": { target } } },
  });
  await server.listen();
  return { server, url: server.resolvedUrls.local[0] };
}

function stopDeps(d) {
  try {
    d.simClock?.stop?.();
  } catch {}
  try {
    d.ambient?.stop?.();
  } catch {}
}

async function shutdownStack() {
  stopDeps(deps);
  await web?.close?.();
  await app?.close?.();
  web = undefined;
  app = undefined;
}

// ---------------------------------------------------------------- 证据工具
const shots = [];
async function shot(page, relative) {
  const file = join(OUT_DIR, relative);
  await mkdir(join(file, ".."), { recursive: true });
  await page.screenshot({ path: file });
  shots.push(relative.split("\\").join("/"));
  return relative;
}

/** 对话流回顶部，「继续上次 / 已恢复 N 个回合」的恢复提示才会出现在截图里。 */
async function scrollLogTop(page) {
  try {
    await page.locator(".log").evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.waitForTimeout(120);
  } catch {}
}

function noteFailure(scope, error) {
  const message = error instanceof Error ? `${error.message}` : String(error);
  failures.push({ scope, message });
  console.error(`[FAIL] ${scope}: ${message}`);
}

// ---------------------------------------------------------------- 浏览器
let browser;
let browserChannel = "";

async function launchBrowser() {
  const channels = [...new Set([process.env.BROWSER_CHANNEL, "msedge", "chrome"].filter(Boolean))];
  const tried = [];
  for (const channel of channels) {
    try {
      const launched = await chromium.launch({ channel, headless: true });
      browserChannel = channel;
      return launched;
    } catch (e) {
      tried.push(`${channel}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }
  throw new Error(`本机 Edge/Chrome 都无法启动：\n${tried.join("\n")}`);
}

async function newPage() {
  const page = await browser.newPage({ viewport: VIEWPORT });
  page.setDefaultTimeout(20000);
  page.on("pageerror", (e) => pageErrors.push({ message: e.message, stack: e.stack ?? "" }));
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const text = m.text();
    // 访客初始化时 /me 401、静态头像 404 是既有预期；
    // 重启窗口里 Vite HMR websocket 被主动断开（ERR_CONNECTION_REFUSED）也是预期。
    const expected = /status of (401|404)/.test(text) || /ERR_CONNECTION_REFUSED/.test(text);
    consoleErrors.push({ text, expected });
  });
  page.on("response", (r) => {
    const status = r.status();
    if (status >= 500) http5xx.push({ status, url: r.url(), method: r.request().method() });
    else if (status >= 400) http4xx.push({ status, url: r.url(), method: r.request().method() });
  });
  return page;
}

// ---------------------------------------------------------------- 页面流程
async function enterGame(page) {
  await page.goto(webUrl);
  await page.getByText(/以访客身份进入/).click();
  await page.getByText("进入游戏", { exact: true }).click();
  const opening = page.waitForResponse(
    (r) => r.url().endsWith("/rooms") && r.request().method() === "POST",
  );
  await page.locator(".scenario-card").first().click();
  const response = await opening;
  assert.ok(response.ok(), `建房接口 HTTP ${response.status()}`);
  const body = await response.json();
  const userId = response.request().headers()["x-user-id"];
  assert.ok(userId, "建房请求缺少 x-user-id，访客身份未注入");
  const headers = { "x-user-id": userId, origin: webUrl.replace(/\/$/, "") };
  return { ...body, userId, headers };
}

function makeApi(page, room) {
  const base = `${webUrl.replace(/\/$/, "")}/api/v1/rooms/${encodeURIComponent(room.roomId)}`;
  const request = async (suffix, data, options = {}) => {
    const response = await page.request.fetch(base + suffix, {
      headers: { ...room.headers, ...(options.headers ?? {}) },
      method: data === undefined ? "GET" : "POST",
      ...(data === undefined ? {} : { data }),
      ...(options.timeout ? { timeout: options.timeout } : {}),
    });
    assert.ok(
      response.ok(),
      `真实接口 ${suffix} HTTP ${response.status()} ${response.url()} ${(await response.text().catch(() => "")).slice(0, 300)}`,
    );
    return response.json();
  };
  return { request, base, room };
}

async function waitProgress(page, text) {
  await page
    .locator(".investigation-heading span")
    .getByText(text, { exact: true })
    .waitFor({ timeout: 25000 });
}

async function submitVerify(page, view) {
  const toggle = page.locator(".verify-toggle");
  assert.equal(await toggle.count(), 1, "缺少「核对证据」开关");
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  const input = page.locator(".composer input").first();
  await input.fill(view.current.clue || view.current.title);
  await page.getByRole("button", { name: "提交核对" }).click();
}

async function clickResume(page) {
  const resume = page.getByText("继续上次", { exact: true });
  await resume.waitFor({ timeout: 20000 });
  await resume.click();
}

function projectHistory(history) {
  return (history ?? []).map((row) => ({
    input: row.input,
    narrative: row.narrative,
    facts: row.facts,
  }));
}

function parseSse(text) {
  const events = [];
  for (const block of text.split("\n\n")) {
    if (!block.trim()) continue;
    const type = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    if (!type || !data) continue;
    try {
      events.push({ type, data: JSON.parse(data) });
    } catch {
      events.push({ type, data: data });
    }
  }
  return events;
}

function countOf(text, marker) {
  return text.split(marker).length - 1;
}

function summarizeSessions(snapshot, roomId) {
  return (snapshot.sessions ?? [])
    .filter((s) => !roomId || s.roomId === roomId)
    .map((s) => ({
      id: s.id,
      roomId: s.roomId,
      turn: s.turn,
      status: s.status,
      participants: [...s.participants],
      recent: (s.recent ?? []).map((round) => ({
        turn: round.turn,
        deliveries: round.deliveries.map((d) => ({
          to: d.to,
          speaker: d.speaker,
          utteranceId: d.utteranceId,
          mode: d.mode,
          channels: [...d.channels],
          target: d.target,
          content: d.content,
          action: d.action,
          notice: d.notice,
        })),
      })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function sessionDeliveries(snapshot, utteranceId) {
  const rows = [];
  for (const session of snapshot.sessions ?? []) {
    for (const round of session.recent ?? []) {
      for (const delivery of round.deliveries) {
        if (delivery.utteranceId === utteranceId) rows.push({ ...delivery, turn: round.turn, sessionId: session.id });
      }
    }
  }
  return rows;
}

/** 断言一条定向回复：SSE 一次、界面一次、target 解析成真实 id、旁听者无正文。 */
function assertAddressedDelivery({ label, response, fixture, room, npcId, uiCount, bystanderId }) {
  assert.equal(response.status, 200, `${label} conversation HTTP ${response.status}`);
  const events = parseSse(response.body);
  assert.ok(
    !events.some((e) => e.type === "conversation.error"),
    `${label} SSE 出现 conversation.error：${JSON.stringify(events.find((e) => e.type === "conversation.error")?.data)}`,
  );
  assert.ok(
    events.some((e) => e.type === "conversation.committed"),
    `${label} SSE 没有 conversation.committed`,
  );
  const deliveries = events
    .filter((e) => e.type === "conversation.utterance")
    .map((e) => e.data.delivery);
  const npcRows = deliveries.filter(
    (d) => d.speaker === npcId && d.content === fixture.content,
  );
  assert.equal(npcRows.length, 1, `${label} 玩家 SSE 收到 NPC 台词 ${npcRows.length} 次（期望 1）`);
  const row = npcRows[0];
  assert.equal(row.to, room.actorId, `${label} 私语收件人不是玩家`);
  assert.equal(row.target, room.actorId, `${label} target 未解析成真实 actorId（实际 ${row.target}）`);
  assert.ok(row.channels.includes("content"), `${label} 玩家投递缺少 content 通道`);
  assert.equal(countOf(response.body, fixture.content), 1, `${label} SSE 正文出现次数不是 1`);
  const misdelivered = deliveries.filter(
    (d) => d.to !== room.actorId && d.content === fixture.content,
  );
  assert.equal(misdelivered.length, 0, `${label} 出现误投：${JSON.stringify(misdelivered)}`);
  assert.ok(
    npcRows[0].utteranceId.startsWith(`utt_${npcId}`) || npcRows[0].utteranceId.length > 0,
    `${label} utteranceId 缺失`,
  );
  if (uiCount !== undefined) {
    assert.equal(uiCount, 1, `${label} 界面渲染次数 ${uiCount}（期望 1）`);
  }
  return row;
}

// ---------------------------------------------------------------- A1：图书馆定向交谈
async function waitLogText(page, marker) {
  await page.waitForFunction(
    (m) => (document.querySelector(".log")?.innerText ?? "").includes(m),
    marker,
    { timeout: 20000 },
  );
  await page.waitForTimeout(300);
}

async function whisperViaUi(page, content) {
  const mode = page.locator(".v2-mode-select");
  await mode.waitFor();
  await mode.selectOption("whisper");
  await page.waitForTimeout(120);
  const action = page.locator(".v2-action");
  if (await action.count()) await action.fill("凑近压低声音");
  await page.locator(".composer input").first().fill(content);
  const responseP = page.waitForResponse(
    (r) => r.url().endsWith("/conversation") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "行动" }).click();
  const response = await responseP;
  return { status: response.status(), body: await response.text() };
}

/** 点「进入图文信息中心」进室内，再用 WASD 走到唯一在场 NPC 身边。 */
async function enterLibraryAndWalkToLin(page, room) {
  const mapBody = await makeApi(page, room).request("/map");
  const mapView = mapBody.map ?? mapBody;
  const library = mapView.scenes.find((scene) => scene.id === "loc_library");
  assert.ok(library, "/map 场景表里没有 loc_library");
  await page.locator(`[title="进入${library.name}"]`).click();
  await page.locator(".campus.interior").waitFor({ timeout: 15000 });

  await page.evaluate(() => document.activeElement?.blur());
  let near = false;
  for (let i = 0; i < 160; i += 1) {
    if (await page.locator(".campus-npc.near").count()) {
      near = true;
      break;
    }
    const geometry = await page.evaluate(() => {
      const hero = document.querySelector(".campus-hero");
      const npc = document.querySelector(".campus-npc");
      if (!hero || !npc) return null;
      const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(hero).transform);
      const parts = (matrix?.[1] ?? "1,0,0,1,0,0").split(",").map(Number);
      const style = npc.getAttribute("style") ?? "";
      return {
        hx: parts[4] ?? 0,
        hy: parts[5] ?? 0,
        nx: Number(/left:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
        ny: Number(/top:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
      };
    });
    if (!geometry) break;
    const keys = [];
    if (Math.abs(geometry.nx - geometry.hx) > 5) keys.push(geometry.nx > geometry.hx ? "d" : "a");
    if (Math.abs(geometry.ny - geometry.hy) > 5) keys.push(geometry.ny > geometry.hy ? "s" : "w");
    if (keys.length === 0) {
      await page.waitForTimeout(120);
      continue;
    }
    for (const key of keys) await page.keyboard.down(key);
    await page.waitForTimeout(110);
    for (const key of keys) await page.keyboard.up(key);
  }
  assert.ok(near, "走到林静身边失败（未出现 .campus-npc.near）");
  await page.locator(".campus-npc.near").click();
  await page.locator(".dock-who").getByText("正在对话").waitFor({ timeout: 10000 });
}

async function scenarioA1(page) {
  const room = await enterGame(page);
  const api = makeApi(page, room);
  await waitProgress(page, "0/15");
  await enterLibraryAndWalkToLin(page, room);

  const npcId = "npc_closed_lin";
  const result = { roomId: room.roomId, actorId: room.actorId, cases: {} };

  // A1a：旧格式称呼 target:"林晓"（林静对玩家的称呼去掉括号说明）
  const oldMarker = `A1-OLD-${RUN_ID}-钥匙在古籍部`;
  replyFixture = { actorId: npcId, target: "林晓", content: oldMarker, action: "把声音压得很低" };
  const oldResponse = await whisperViaUi(page, `A1-OLD-${RUN_ID}-玩家私语`);
  await waitLogText(page, oldMarker);
  const oldLog = await page.locator(".log").innerText();
  const oldUiCount = countOf(oldLog, oldMarker);
  const oldRow = assertAddressedDelivery({
    label: "A1 旧格式称呼",
    response: oldResponse,
    fixture: replyFixture,
    room,
    npcId,
    uiCount: oldUiCount,
  });
  await shot(page, "a1/a1-old-format.png");

  // A1b：真实 target ID
  const idMarker = `A1-ID-${RUN_ID}-钥匙在古籍部`;
  replyFixture = { actorId: npcId, target: room.actorId, content: idMarker, action: "把声音压得很低" };
  const idResponse = await whisperViaUi(page, `A1-ID-${RUN_ID}-玩家私语`);
  await waitLogText(page, idMarker);
  const idLog = await page.locator(".log").innerText();
  const idUiCount = countOf(idLog, idMarker);
  const idRow = assertAddressedDelivery({
    label: "A1 真实 target ID",
    response: idResponse,
    fixture: replyFixture,
    room,
    npcId,
    uiCount: idUiCount,
  });
  await shot(page, "a1/a1-real-id.png");

  // 会话快照里逐收件者断言：私语正文只到「玩家 + 说话人」，没有第三人
  const sessions = deps.conversation.host.exportSessions(room.roomId);
  const oldRows = sessionDeliveries(sessions, oldRow.utteranceId);
  const idRows = sessionDeliveries(sessions, idRow.utteranceId);
  const checkRows = (rows, utteranceId) => {
    const contentRows = rows.filter((d) => d.channels.includes("content"));
    assert.equal(contentRows.length, 2, `${utteranceId} 正文投递份数 ${contentRows.length}（期望 2：玩家 + 说话人）`);
    assert.deepEqual(
      contentRows.map((d) => d.to).sort(),
      [room.actorId, npcId].sort(),
      `${utteranceId} 正文投递对象不对`,
    );
    assert.equal(new Set(contentRows.map((d) => d.utteranceId)).size, 1);
  };
  checkRows(oldRows, oldRow.utteranceId);
  checkRows(idRows, idRow.utteranceId);
  const session = (sessions.sessions ?? []).find((s) => s.roomId === room.roomId);
  assert.ok(session, "会话快照里没有该房间会话");
  assert.equal(session.turn, 2, `会话 turn=${session.turn}（期望 2）`);

  result.cases.oldFormat = {
    pass: true,
    sentTarget: "林晓",
    resolvedTarget: oldRow.target,
    playerSseTo: oldRow.to,
    uiCount: oldUiCount,
    recipientContentRows: oldRows.filter((d) => d.channels.includes("content")).map((d) => d.to),
    utteranceId: oldRow.utteranceId,
  };
  result.cases.realId = {
    pass: true,
    sentTarget: room.actorId,
    resolvedTarget: idRow.target,
    playerSseTo: idRow.to,
    uiCount: idUiCount,
    recipientContentRows: idRows.filter((d) => d.channels.includes("content")).map((d) => d.to),
    utteranceId: idRow.utteranceId,
  };
  result.sessionId = session.id;
  result.sessionTurn = session.turn;
  result.userId = room.userId;
  result.headers = room.headers;

  // 附加观察（不作为 A1 通过条件）：page.reload() 后界面是否回放 v2 会话台词。
  // v2 台词不进 /history，刷新只能恢复「已提交事件」形成的历史；B1 才负责按收件者投影回放。
  try {
    const historyBeforeReload = await makeApi(page, room).request("/history");
    await page.reload();
    await clickResume(page);
    await waitProgress(page, "0/15");
    const headingAfterReload = await page.locator(".investigation-heading span").innerText();
    const logAfterReload = await page.locator(".log").innerText();
    await scrollLogTop(page);
    await shot(page, "a1/a1-after-reload.png");
    result.reloadObservation = {
      progressAfter: headingAfterReload.trim(),
      restoredHistoryCount: historyBeforeReload.history.length,
      uiShowsResume: logAfterReload.includes("继续上次"),
      oldWhisperVisible: logAfterReload.includes(oldMarker),
      realIdWhisperVisible: logAfterReload.includes(idMarker),
      note: "v2 会话台词不在 /history 里，刷新后界面不回放；按计划属 B1 范围，不计入 A1 判定。",
    };
  } catch (e) {
    result.reloadObservation = {
      error: String(e instanceof Error ? e.message : e),
      note: "刷新观察未能执行；A1 主体断言已在刷新前完成，失败原因见 error。",
    };
  }
  return result;
}

// ---------------------------------------------------------------- A1：旁听者收不到私语
async function postConversation(page, room, payload) {
  const response = await page.request.fetch(
    `${webUrl.replace(/\/$/, "")}/api/v1/rooms/${encodeURIComponent(room.roomId)}/conversation`,
    {
      method: "POST",
      headers: { ...room.headers, accept: "text/event-stream" },
      data: payload,
      timeout: 30000,
    },
  );
  return { status: response.status(), body: await response.text() };
}

async function scenarioBystander(page, sourceRoom) {
  // 同一访客新建一个房间，走到一食堂：在场 = 玩家 + 马骁(npc_closed_ma) + 金满堂(npc_closed_jin)
  const createResponse = await page.request.post(`${webUrl.replace(/\/$/, "")}/api/v1/rooms`, {
    headers: sourceRoom.headers,
    data: { mode: "solo", scenarioId: "closed_stacks" },
  });
  assert.ok(createResponse.ok(), `旁听场景建房 HTTP ${createResponse.status()}`);
  const created = await createResponse.json();
  const room = { ...created, headers: sourceRoom.headers, userId: sourceRoom.userId, webUrl };

  const travelResponse = await page.request.post(
    `${webUrl.replace(/\/$/, "")}/api/v1/rooms/${encodeURIComponent(room.roomId)}/map/travel`,
    { headers: room.headers, data: { actorId: room.actorId, locId: "loc_canteen" } },
  );
  assert.ok(travelResponse.ok(), `前往食堂 HTTP ${travelResponse.status()}`);
  const state = await (async () => {
    const r = await page.request.get(
      `${webUrl.replace(/\/$/, "")}/api/v1/rooms/${encodeURIComponent(room.roomId)}/state`,
      { headers: room.headers },
    );
    assert.ok(r.ok(), `/state HTTP ${r.status()}`);
    return r.json();
  })();
  const present = state.room?.scene?.presentIds ?? [];
  assert.deepEqual(
    [...present].sort(),
    [room.actorId, "npc_closed_ma", "npc_closed_jin"].sort(),
    `食堂在场者不对：${JSON.stringify(present)}`,
  );

  const npcId = "npc_closed_ma";
  const bystanderId = "npc_closed_jin";
  const result = { roomId: room.roomId, actorId: room.actorId, cases: {} };
  const cases = [
    { key: "oldFormat", target: "林晓", marker: `BYS-OLD-${RUN_ID}-钥匙在古籍部` },
    { key: "realId", target: room.actorId, marker: `BYS-ID-${RUN_ID}-钥匙在古籍部` },
  ];
  for (const entry of cases) {
    replyFixture = {
      actorId: npcId,
      target: entry.target,
      content: entry.marker,
      action: "把声音压得很低",
    };
    const clientTurnId = `bystander_${entry.key}_${Date.now()}`;
    const response = await postConversation(page, room, {
      actorId: room.actorId,
      clientTurnId,
      utterance: {
        id: `utt_${clientTurnId}`,
        speaker: room.actorId,
        mode: "whisper",
        target: npcId,
        content: `BYS-${entry.key}-${RUN_ID}-玩家私语`,
        action: "凑近压低声音",
      },
    });
    const row = assertAddressedDelivery({
      label: `旁听场景 ${entry.key}`,
      response,
      fixture: replyFixture,
      room,
      npcId,
      bystanderId,
    });
    const sessions = deps.conversation.host.exportSessions(room.roomId);
    const rows = sessionDeliveries(sessions, row.utteranceId);
    const contentRows = rows.filter((d) => d.channels.includes("content"));
    assert.deepEqual(
      contentRows.map((d) => d.to).sort(),
      [room.actorId, npcId].sort(),
      `旁听场景 ${entry.key} 正文投递对象不对：${JSON.stringify(contentRows)}`,
    );
    const bystanderRows = rows.filter((d) => d.to === bystanderId);
    assert.equal(bystanderRows.length, 1, `旁听者投递行数 ${bystanderRows.length}（期望 1）`);
    const bystanderRow = bystanderRows[0];
    assert.deepEqual(bystanderRow.channels, ["action"], `旁听者收到通道 ${JSON.stringify(bystanderRow.channels)}（期望仅 action）`);
    assert.equal(bystanderRow.content, undefined, "旁听者收到了私语正文");
    assert.equal(
      JSON.stringify(bystanderRow).includes(entry.marker),
      false,
      "旁听者投递里出现私语正文",
    );
    assert.equal(countOf(response.body, entry.marker), 1, `${entry.key} SSE 正文出现次数不是 1`);
    result.cases[entry.key] = {
      pass: true,
      sentTarget: entry.target,
      resolvedTarget: row.target,
      playerSseTo: row.to,
      recipientContentRows: contentRows.map((d) => d.to),
      bystander: { to: bystanderRow.to, channels: bystanderRow.channels, hasContent: false },
      utteranceId: row.utteranceId,
    };
  }
  return result;
}

// ---------------------------------------------------------------- 四结局
async function runEnding(page, ending, hooks) {
  const t0 = Date.now();
  const room = await enterGame(page);
  const api = makeApi(page, room);
  await waitProgress(page, "0/15");
  const decisionsBefore = decisions;
  const steps = [];
  const observed = { refresh: null, restart: null };
  let endingReply = "";

  for (let index = 0; index < 15; index += 1) {
    if (index === 8 && hooks?.beforeStep) await hooks.beforeStep({ page, room, api, observed, index });

    const story = await api.request("/story");
    const view = story.investigation;
    assert.equal(view.completed, index, `《${ending}》第 ${index + 1} 步 completed=${view.completed}（期望 ${index}）`);
    assert.equal(story.roomId, room.roomId);

    for (const prop of view.current.props) {
      await api.request("/map/travel", { actorId: room.actorId, locId: prop.locId });
      await api.request("/story/inspect", { step: view.step, propId: prop.id });
    }
    await api.request("/map/travel", { actorId: room.actorId, locId: view.current.locId });

    if (index === 14) {
      const buttons = page.locator(".investigation-endings");
      const chosen = view.endings.find((item) => item.id === ending);
      assert.ok(chosen, `《${ending}》结局按钮缺失`);
      await buttons.getByText(chosen.label, { exact: true }).click();
      const endingResponse = page.waitForResponse(
        (r) => r.url().includes("/story/ending") && r.request().method() === "POST",
      );
      await buttons.getByText(/^确认：/).click();
      const response = await endingResponse;
      assert.ok(response.ok(), `结局接口 HTTP ${response.status()}`);
      const body = await response.json();
      assert.equal(body.ending?.id, ending, `结局返回 ${body.ending?.id}（期望 ${ending}）`);
      endingReply = body.ending?.reply ?? "";
    } else {
      await submitVerify(page, view);
    }
    await waitProgress(page, `${index + 1}/15`);
    steps.push({ index, step: view.step, completed: index + 1 });
  }

  assert.equal(decisions - decisionsBefore, 14, `《${ending}》decisions 调用 ${decisions - decisionsBefore}（期望 14）`);
  const finalStory = await api.request("/story");
  assert.equal(finalStory.route, String(ENDINGS.indexOf(ending) + 1), `《${ending}》route=${finalStory.route}`);
  await page.waitForTimeout(300);
  // 15/15 落定即截一张；等结局正文在界面上完整出现后再截“终局”图，两张证据语义不同。
  await shot(page, `${ending}/final-15of15.png`);
  if (endingReply) {
    await waitLogText(page, endingReply);
    const endingLog = await page.locator(".log").innerText();
    assert.ok(endingLog.includes(endingReply), `《${ending}》结局正文没有渲染到界面`);
  }
  await shot(page, `${ending}/ending.png`);

  return {
    pass: true,
    durationMs: Date.now() - t0,
    roomId: room.roomId,
    actorId: room.actorId,
    route: finalStory.route,
    endingReply,
    decisions: { before: decisionsBefore, after: decisions, delta: decisions - decisionsBefore, expected: 14 },
    steps,
    observed,
    screenshots: [`${ending}/final-15of15.png`, `${ending}/ending.png`],
  };
}

/** 刷新续玩：page.reload() → 继续上次 → 进度与历史一致。 */
async function refreshScenario({ page, room, api }) {
  const t0 = Date.now();
  const headingBefore = await page.locator(".investigation-heading span").innerText();
  const historyBefore = await api.request("/history");
  await shot(page, "refresh/refresh-before.png");
  await page.reload();
  await clickResume(page);
  await waitProgress(page, headingBefore.trim());
  const headingAfter = await page.locator(".investigation-heading span").innerText();
  assert.equal(headingAfter.trim(), headingBefore.trim(), `刷新后进度 ${headingAfter}（期望 ${headingBefore}）`);
  await page.waitForTimeout(600);
  const historyAfter = await api.request("/history");
  assert.deepEqual(
    projectHistory(historyAfter.history),
    projectHistory(historyBefore.history),
    "刷新后 /history 与刷新前不一致",
  );
  const log = await page.locator(".log").innerText();
  assert.ok(log.includes("继续上次"), "刷新后界面没有「继续上次」恢复提示");
  const sample = historyBefore.history
    .flatMap((row) => [row.input, row.narrative, ...(row.facts ?? [])])
    .map((text) => (text ?? "").trim())
    .filter((text) => text.length > 4)
    .sort((a, b) => b.length - a.length)[0];
  assert.ok(sample, "刷新前没有可校验的历史文本");
  assert.ok(log.includes(sample), `刷新后界面缺少历史行：${sample}`);
  await scrollLogTop(page);
  await shot(page, "refresh/refresh-after.png");
  return {
    pass: true,
    durationMs: Date.now() - t0,
    progressBefore: headingBefore.trim(),
    progressAfter: headingAfter.trim(),
    historyCountBefore: historyBefore.history.length,
    historyCountAfter: historyAfter.history.length,
    historySample: sample,
    uiShowsResume: true,
  };
}

/** 重启恢复：关掉 Fastify + Vite，用同一 dataDir/端口重建，再用原房间继续。 */
async function restartScenario({ page, room, api, a1Snapshot }) {
  const t0 = Date.now();
  const headingBefore = await page.locator(".investigation-heading span").innerText();
  const historyBefore = await api.request("/history");
  const sessionsBefore = a1Snapshot
    ? summarizeSessions(deps.conversation.host.exportSessions(a1Snapshot.roomId), a1Snapshot.roomId)
    : null;
  await shot(page, "restart/restart-before.png");

  await shutdownStack();
  const reborn = await bootApp(apiPort);
  app = reborn.server;
  deps = reborn.created;
  apiPort = reborn.port;
  apiUrl = reborn.address;
  const rebornWeb = await bootWeb(apiUrl);
  web = rebornWeb.server;
  assert.equal(rebornWeb.url, webUrl, `重建后前端地址变化：${rebornWeb.url} != ${webUrl}`);
  const restartDurationMs = Date.now() - t0;

  // 会话快照：同一 dataDir 重建后，A1 房间的会话 id/turn/投递必须一致
  assert.ok(sessionsBefore, "重启场景缺少 A1 会话快照基线");
  const sessionsAfter = summarizeSessions(deps.conversation.host.exportSessions(a1Snapshot.roomId), a1Snapshot.roomId);
  assert.deepEqual(sessionsAfter, sessionsBefore, "重启后会话快照与重启前不一致");
  const restoredHostSession = deps.conversation.host.getByRoom(a1Snapshot.roomId);
  assert.ok(restoredHostSession, "重启后 host 里没有恢复 A1 房间会话");

  await page.reload();
  await clickResume(page);
  await waitProgress(page, headingBefore.trim());
  const headingAfter = await page.locator(".investigation-heading span").innerText();
  assert.equal(headingAfter.trim(), headingBefore.trim(), `重启后进度 ${headingAfter}（期望 ${headingBefore}）`);
  await page.waitForTimeout(800);
  const historyAfter = await api.request("/history");
  assert.deepEqual(
    projectHistory(historyAfter.history),
    projectHistory(historyBefore.history),
    "重启后 /history 与重启前不一致",
  );
  const log = await page.locator(".log").innerText();
  assert.ok(log.includes("继续上次"), "重启后界面没有「继续上次」恢复提示");

  // 重启后向 A1 房间追加一回合：必须复用恢复的会话（不出现 conversation.opened）
  replyFixture = {
    actorId: "npc_closed_lin",
    target: a1Snapshot.actorId,
    content: `RESTART-${RUN_ID}-钥匙在古籍部`,
    action: "把声音压得很低",
  };
  const resumedResponse = await postConversation(page, a1Snapshot, {
    actorId: a1Snapshot.actorId,
    clientTurnId: `restart_${Date.now()}`,
    utterance: {
      id: `utt_restart_${Date.now()}`,
      speaker: a1Snapshot.actorId,
      mode: "whisper",
      target: "npc_closed_lin",
      content: `RESTART-${RUN_ID}-玩家私语`,
      action: "凑近压低声音",
    },
  });
  replyFixture = null;
  const resumedEvents = parseSse(resumedResponse.body);
  assert.ok(
    !resumedEvents.some((event) => event.type === "conversation.opened"),
    "重启后追加回合新开了会话（conversation.opened）",
  );
  const resumedCommit = resumedEvents.find((event) => event.type === "conversation.committed");
  assert.ok(resumedCommit, "重启后追加回合没有 committed");
  assert.equal(resumedCommit.data.sessionId, a1Snapshot.sessionId, "重启后会话 id 变了");
  assert.equal(resumedCommit.data.turn, a1Snapshot.sessionTurn + 1, "重启后会话 turn 不连续");
  await scrollLogTop(page);
  await shot(page, "restart/restart-after.png");

  return {
    pass: true,
    durationMs: Date.now() - t0,
    restartDurationMs,
    progressBefore: headingBefore.trim(),
    progressAfter: headingAfter.trim(),
    historyCount: historyAfter.history.length,
    historyEqual: true,
    a1RoomId: a1Snapshot.roomId,
    sessionsRestored: true,
    sessionId: resumedCommit.data.sessionId,
    sessionTurn: resumedCommit.data.turn,
    previousTurn: a1Snapshot.sessionTurn,
  };
}

// ---------------------------------------------------------------- 主流程
async function main() {
  await rm(DATA_DIR, { recursive: true, force: true });
  await mkdir(DATA_DIR, { recursive: true });

  const booted = await bootApp(0);
  app = booted.server;
  deps = booted.created;
  apiPort = booted.port;
  apiUrl = booted.address;
  const bootedWeb = await bootWeb(apiUrl);
  web = bootedWeb.server;
  webUrl = bootedWeb.url;
  browser = await launchBrowser();
  console.log(`[e2e] runId=${RUN_ID} sha=${sha()} branch=${branch()}`);
  console.log(`[e2e] web=${webUrl} api=${apiUrl} dataDir=${DATA_DIR} channel=${browserChannel}`);

  const run = {
    runId: RUN_ID,
    sha: sha(),
    branch: branch(),
    startedAt: startedAt.toISOString(),
    dataDir: DATA_DIR,
    webUrl,
    browserChannel,
    endings: {},
    a1: null,
    a1Bystander: null,
    refresh: null,
    restart: null,
    decisions: { total: 0, expected: 56 },
    pass: false,
    failures,
    screenshots: shots,
  };

  // 1) A1 定向交谈（图书馆：林静 → 玩家，旧称呼 + 真实 ID）
  let a1Snapshot = null;
  let a1DurationMs = 0;
  {
    const page = await newPage();
    const t0 = Date.now();
    try {
      const result = await scenarioA1(page);
      a1DurationMs = Date.now() - t0;
      run.a1 = { pass: true, durationMs: a1DurationMs, ...result };
      a1Snapshot = {
        roomId: result.roomId,
        actorId: result.actorId,
        userId: result.userId,
        headers: result.headers,
        sessionId: result.sessionId,
        sessionTurn: result.sessionTurn,
      };
      console.log("[e2e] A1 定向交谈 PASS");
    } catch (e) {
      a1DurationMs = Date.now() - t0;
      noteFailure("A1 定向交谈", e);
      run.a1 = { pass: false, durationMs: a1DurationMs, error: String(e instanceof Error ? e.message : e) };
    } finally {
      await page.close();
    }
  }

  // 2) 旁听者收不到私语（食堂：马骁 + 金满堂在场）
  let bystanderDurationMs = 0;
  {
    const page = await newPage();
    const t0 = Date.now();
    try {
      assert.ok(a1Snapshot, "A1 场景失败，无法继续旁听场景");
      const result = await scenarioBystander(page, a1Snapshot);
      bystanderDurationMs = Date.now() - t0;
      run.a1Bystander = { pass: true, durationMs: bystanderDurationMs, ...result };
      console.log("[e2e] A1 旁听隔离 PASS");
    } catch (e) {
      bystanderDurationMs = Date.now() - t0;
      noteFailure("A1 旁听隔离", e);
      run.a1Bystander = { pass: false, durationMs: bystanderDurationMs, error: String(e instanceof Error ? e.message : e) };
    } finally {
      replyFixture = null;
      await page.close();
    }
  }

  // 3) 四结局；police 中段刷新续玩，broker 中段重启恢复
  for (const ending of ENDINGS) {
    const page = await newPage();
    try {
      const observed = { refresh: null, restart: null };
      const hooks = {
        async beforeStep(context) {
          if (ending === "police") {
            observed.refresh = await refreshScenario(context);
            run.refresh = observed.refresh;
            console.log(`[e2e] 刷新续玩 PASS (${observed.refresh.progressAfter})`);
          }
          if (ending === "broker") {
            assert.ok(a1Snapshot, "A1 场景失败，无法继续重启恢复场景");
            observed.restart = await restartScenario({ ...context, a1Snapshot });
            run.restart = observed.restart;
            console.log(`[e2e] 重启恢复 PASS (${observed.restart.progressAfter})`);
          }
        },
      };
      const result = await runEnding(page, ending, hooks);
      result.observed = observed;
      run.endings[ending] = result;
      console.log(`[e2e] ${ending} PASS 15/15 decisions=${result.decisions.delta}`);
    } catch (e) {
      noteFailure(`结局 ${ending}`, e);
      run.endings[ending] = { pass: false, error: String(e instanceof Error ? e.message : e) };
      try {
        await shot(page, `${ending}/failed.png`);
      } catch {}
    } finally {
      await page.close();
    }
  }

  run.decisions.total = decisions;
  // 模型调用计数：decisions = storyJudge 判定；conversation = NPC 对话模型调用
  const conversationCalls = llmCalls.filter((call) => call.purpose === "conversation");
  run.llmCalls = {
    total: llmCalls.length,
    conversation: conversationCalls.length,
    conversationByActor: conversationCalls.reduce((acc, call) => {
      acc[call.actorId] = (acc[call.actorId] ?? 0) + 1;
      return acc;
    }, {}),
    byPurpose: llmCalls.reduce((acc, call) => {
      acc[call.purpose] = (acc[call.purpose] ?? 0) + 1;
      return acc;
    }, {}),
  };
  run.finishedAt = new Date().toISOString();
  run.durationMs = Date.now() - startedAt.getTime();
  run.pageErrors = pageErrors;
  run.http5xx = http5xx;
  run.consoleErrors = consoleErrors;
  run.http4xx = http4xx;
  run.consoleErrorStats = {
    total: consoleErrors.length,
    expected: consoleErrors.filter((entry) => entry.expected).length,
    unexpected: consoleErrors.filter((entry) => !entry.expected).length,
  };
  // 场景清单（报告/复核用）：名称、结果、耗时、房间、调用次数
  run.scenarios = [
    {
      id: "A1-library",
      name: "A1 定向交谈（旧称呼 + 真实 ID）",
      pass: run.a1?.pass === true,
      durationMs: a1DurationMs,
      roomId: run.a1?.roomId,
      decisions: 0,
      detail: run.a1?.cases,
    },
    {
      id: "A1-bystander",
      name: "A1 旁听隔离（食堂 ma+jin）",
      pass: run.a1Bystander?.pass === true,
      durationMs: bystanderDurationMs,
      roomId: run.a1Bystander?.roomId,
      decisions: 0,
      detail: run.a1Bystander?.cases,
    },
    {
      id: "refresh",
      name: "刷新续玩（police 8/15 时 reload）",
      pass: run.refresh?.pass === true,
      durationMs: run.refresh?.durationMs ?? 0,
      progress: run.refresh ? `${run.refresh.progressBefore} → ${run.refresh.progressAfter}` : null,
    },
    {
      id: "restart",
      name: "重启恢复（broker 8/15 时重建 Fastify+Vite）",
      pass: run.restart?.pass === true,
      durationMs: run.restart?.durationMs ?? 0,
      progress: run.restart ? `${run.restart.progressBefore} → ${run.restart.progressAfter}` : null,
    },
    ...ENDINGS.map((ending) => ({
      id: `ending-${ending}`,
      name: `结局 ${ending}（独立新房 15 步）`,
      pass: run.endings[ending]?.pass === true,
      durationMs: run.endings[ending]?.durationMs ?? 0,
      roomId: run.endings[ending]?.roomId,
      route: run.endings[ending]?.route,
      decisions: run.endings[ending]?.decisions?.delta ?? 0,
    })),
  ];
  run.pass =
    failures.length === 0 &&
    pageErrors.length === 0 &&
    http5xx.length === 0 &&
    ENDINGS.every((ending) => run.endings[ending]?.pass === true) &&
    run.a1?.pass === true &&
    run.a1Bystander?.pass === true &&
    run.refresh?.pass === true &&
    run.restart?.pass === true &&
    decisions === 56;
  run.screenshots = shots;
  // 不把请求头（访客 id）带进证据文件
  if (run.a1) delete run.a1.headers;
  if (run.a1Bystander) delete run.a1Bystander.headers;

  await writeFile(join(OUT_DIR, "run.json"), JSON.stringify(run, null, 2), "utf8");
  await writeFile(
    join(OUT_DIR, "errors.json"),
    JSON.stringify(
      {
        runId: RUN_ID,
        pageErrors,
        consoleErrors,
        consoleErrorStats: run.consoleErrorStats,
        http4xx,
        http5xx,
        expectedNote:
          "预期项：访客初始化 /api/v1/auth/me 401、缺失头像/贴图 404；重启窗口内 Vite HMR websocket " +
          "ERR_CONNECTION_REFUSED（由主动关闭 dev server 造成）。真实 JS 异常走 pageerror，接口/SSE 5xx 一律视为失败。",
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(`[e2e] run.json -> ${join(OUT_DIR, "run.json")}`);
  console.log(`[e2e] 截图 ${shots.length} 张；pageerror=${pageErrors.length}；5xx=${http5xx.length}；decisions=${decisions}`);
  if (!run.pass) {
    console.error(`[e2e] FAIL：${failures.length} 项失败`);
    process.exitCode = 1;
  } else {
    console.log("[e2e] ALL PASS");
  }
}

function sha() {
  try {
    return execSync("git rev-parse HEAD", { cwd: process.cwd(), encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}
function branch() {
  try {
    return execSync("git rev-parse --abbrev-ref HEAD", { cwd: process.cwd(), encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

let mainError = null;
try {
  await main();
} catch (e) {
  mainError = e;
  console.error("[e2e] 顶层失败：", e);
  process.exitCode = 1;
} finally {
  await shutdownStack();
  try {
    await browser?.close?.();
  } catch {}
  try {
    await writeFile(
      join(OUT_DIR, "errors.json"),
      JSON.stringify(
        {
          runId: RUN_ID,
          topLevelError: mainError ? String(mainError.stack ?? mainError) : null,
          pageErrors,
          consoleErrors,
          consoleErrorStats: {
            total: consoleErrors.length,
            expected: consoleErrors.filter((entry) => entry.expected).length,
            unexpected: consoleErrors.filter((entry) => !entry.expected).length,
          },
          http4xx,
          http5xx,
          expectedNote:
            "预期项：访客初始化 /api/v1/auth/me 401、缺失头像/贴图 404；重启窗口内 Vite HMR websocket " +
            "ERR_CONNECTION_REFUSED（由主动关闭 dev server 造成）。真实 JS 异常走 pageerror，接口/SSE 5xx 一律视为失败。",
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch {}
}
