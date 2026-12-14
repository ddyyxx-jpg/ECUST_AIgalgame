#!/usr/bin/env node
/**
 * P1-1 / P1-2 / P1-3 浏览器专项 E2E：自动核对（不是手动核对）。
 *
 * 真实链路：Fastify 真应用（createApp + registerRoutes + 真 HTTP/SSE + 真文件存档）
 *          + Vite dev server + playwright-core（本机 Edge/Chrome，headless）
 *          + 固定模型桩（只替换外部 LLM 返回）。
 *
 * 三个场景（每个都从独立新房开始，临时存档目录，绝不碰真实游戏数据）：
 *   A. P1-3 正向：玩家定向发言正文含未认识 NPC 真名 → 回显被脱敏；不点「核对证据」，
 *      自动核对必须触发（进度 0/15 → 1/15，判定调用一次），且界面不得出现真名。
 *   B. P1-1 负向：目标 NPC 沉默（模型全 silent）→ 不点「核对证据」，进度必须停在 0/15，
 *      判定调用 0 次（修复前这里会误推进）。
 *   C. P1-2 断流重试：第一次 /conversation 响应被截断（服务端其实已提交）→ 出现「重试」；
 *      点重试（同 clientTurnId 回放，不再调模型）→ 自动核对必须在这里触发：
 *      进度 1/15、判定 1 次、校验 /story/verify 的请求 ID = chat_<clientTurnId>。
 *
 * 用法（从 review 根目录）：
 *   $env:NODE_PATH='F:\AIgame\e2e-tools\node_modules'
 *   node --import tsx scripts/closed-stacks-auto-verify.mjs
 *
 * 可选：E2E_OUT_DIR（默认 F:\AIgame\e2e-runs\auto-verify-<时间戳>）。
 */
import { createRequire } from "node:module";
import { mkdir, rm, writeFile, cp } from "node:fs/promises";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createServer } from "vite";
import { createApp } from "../apps/server/src/bootstrap.ts";
import { registerRoutes } from "../apps/server/src/routes.ts";
import { closedStacks } from "../content/story/closed-stacks/closed-stacks-data.ts";

process.env.GALGAME_GOSSIP_SCAN_MS = "0";
process.env.GALGAME_CONVERSATION_TICK_MS = "0";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT_DIR = resolve(process.env.E2E_OUT_DIR ?? join(process.cwd(), "..", "e2e-runs", `auto-verify-${stamp}`));
const DATA_DIR = join(OUT_DIR, "data");
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 5174);
const VIEWPORT = { width: 1500, height: 960 };
const LIN = "npc_closed_lin";

const failures = [];
const pageErrors = [];
const http5xx = [];
const shots = [];
let decisions = 0;
let conversationCalls = 0;
/** 每个 NPC 的固定模型返回；null = 沉默。 */
let replies = null;

const { chromium } = (() => {
  try {
    return createRequire(import.meta.url)("playwright-core");
  } catch {
    return createRequire(resolve(process.cwd(), "..", "e2e-tools", "package.json"))("playwright-core");
  }
})();

const fixtureResult = (obj) => ({
  raw: JSON.stringify(obj),
  json: obj,
  model: "fixture",
  latencyMs: 0,
  usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
});

/** 只替换外部模型返回：conversation 按 replies，decision 接受，ambient 空，其他 silent。 */
function installModelFixture(deps) {
  deps.storyJudge = {
    async decide() {
      decisions += 1;
      return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } };
    },
  };
  const sw = deps.settings.sw;
  sw.chat = async (req) => {
    if (req.purpose === "ambient") return fixtureResult([]);
    if (req.purpose !== "conversation") return fixtureResult({ kind: "silent", reason: "fixture_other" });
    conversationCalls += 1;
    const plan = replies?.[req.actorId];
    if (!plan) return fixtureResult({ kind: "silent", reason: "fixture_silent" });
    return fixtureResult({
      kind: "speak",
      utterance: { mode: "addressed", target: plan.target, content: plan.content, action: "把声音压低" },
    });
  };
}

let app;
let deps;
let web;
let webUrl = "";

async function bootApp() {
  const created = await createApp({
    port: 0,
    host: "127.0.0.1",
    dataDir: DATA_DIR,
    contentDir: "content",
    adminToken: `e2e-${Math.random().toString(36).slice(2)}`,
    trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  installModelFixture(created);
  const server = Fastify({ forceCloseConnections: true });
  registerRoutes(server, created);
  const address = await server.listen({ port: 0, host: "127.0.0.1" });
  return { server, created, port: Number(new URL(address).port) };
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

async function shot(page, name) {
  const file = join(OUT_DIR, "shots", name);
  await mkdir(join(file, ".."), { recursive: true });
  await page.screenshot({ path: file });
  shots.push(`shots/${name}`);
}

function noteFailure(scope, error) {
  const message = error instanceof Error ? error.message : String(error);
  failures.push({ scope, message });
  console.error(`[FAIL] ${scope}: ${message}`);
}

async function launchBrowser() {
  const tried = [];
  for (const channel of [process.env.BROWSER_CHANNEL, "msedge", "chrome"].filter(Boolean)) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (e) {
      tried.push(`${channel}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
    }
  }
  throw new Error(`本机 Edge/Chrome 都无法启动：\n${tried.join("\n")}`);
}

async function newPage(browser) {
  const page = await browser.newPage({ viewport: VIEWPORT });
  page.setDefaultTimeout(25000);
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 500) http5xx.push({ status: r.status(), url: r.url() });
  });
  return page;
}

async function enterGame(page) {
  await page.goto(webUrl);
  await page.getByText(/以访客身份进入/).click();
  await page.getByText("进入游戏", { exact: true }).click();
  const opening = page.waitForResponse((r) => r.url().endsWith("/rooms") && r.request().method() === "POST");
  await page.locator(".scenario-card").first().click();
  const response = await opening;
  assert.ok(response.ok(), `建房接口 HTTP ${response.status()}`);
  const body = await response.json();
  const userId = response.request().headers()["x-user-id"];
  assert.ok(userId, "建房请求缺少 x-user-id");
  return { ...body, userId, headers: { "x-user-id": userId, origin: webUrl.replace(/\/$/, "") } };
}

function makeApi(page, room) {
  const base = `${webUrl.replace(/\/$/, "")}/api/v1/rooms/${encodeURIComponent(room.roomId)}`;
  const request = async (suffix, data) => {
    const res = await page.request.fetch(base + suffix, {
      headers: room.headers,
      method: data === undefined ? "GET" : "POST",
      ...(data === undefined ? {} : { data }),
    });
    assert.ok(res.ok(), `真实接口 ${suffix} HTTP ${res.status()} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return res.json();
  };
  return { request, post: (suffix, data) => request(suffix, data) };
}

/** 进图信中心室内，走到唯一的在场 NPC 身边并点开对话（与主 E2E 同款路径）。 */
async function enterLibraryAndWalkToLin(page, api) {
  const mapBody = await api.request("/map");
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

async function progressText(page) {
  return (await page.locator(".investigation-heading span").first().innerText()).trim();
}

async function prepareRoom(page) {
  const room = await enterGame(page);
  const api = makeApi(page, room);
  await page.locator(".investigation-heading span").first().waitFor({ timeout: 25000 });
  assert.equal(await progressText(page), "0/15", "新房进度不是 0/15");
  await enterLibraryAndWalkToLin(page, api);
  // 真实调查步骤：拿走工作证（t1 的核对前提）
  await api.post("/story/inspect", { step: "t1", propId: "lib_stretcher" });
  return { room, api };
}

/** 定向发言（走真实 UI：说话类型 addressed + 输入框 + 行动按钮）。 */
async function sendAddressed(page, content) {
  const mode = page.locator(".v2-mode-select");
  await mode.waitFor({ timeout: 15000 });
  await mode.selectOption("addressed");
  await page.locator(".composer input").first().fill(content);
  const responseP = page.waitForResponse((r) => r.url().endsWith("/conversation") && r.request().method() === "POST");
  await page.getByRole("button", { name: "行动", exact: true }).click();
  const response = await responseP;
  return { status: response.status(), body: await response.text().catch(() => "") };
}

async function waitIdle(page) {
  // 自动核对在回合 finally 之后异步发起；进度变了说明核对已回包，这里再留一点渲染时间
  await page.waitForTimeout(1200);
}

// ------------------------------------------------------------------ 场景 A：P1-3 脱敏下的自动核对
async function caseMaskedAutoVerify(browser) {
  const page = await newPage(browser);
  const result = { name: "A: 脱敏回显下自动核对（P1-3）", pass: false };
  try {
    const { room } = await prepareRoom(page);
    const verifyRequests = [];
    page.on("request", (r) => {
      if (!r.url().endsWith("/story/verify")) return;
      try {
        verifyRequests.push(JSON.parse(r.postData() ?? "{}"));
      } catch {
        verifyRequests.push({});
      }
    });
    const before = { decisions, conversationCalls };
    // 正文里带未认识 NPC 的真名：回显会被服务端按认识范围脱敏成外貌占位名
    const content = "我去找陈默确认一下工作证上周文英的事，她今晚是在这里值班吗？";
    replies = { [LIN]: { target: room.actorId, content: "值班的不是他，今晚换过人。" } };
    const sent = await sendAddressed(page, content);
    assert.equal(sent.status, 200, `会话接口 HTTP ${sent.status}`);

    // 不点「核对证据」，只等自动核对把进度推到 1/15
    await page.waitForFunction(
      () => (document.querySelector(".investigation-heading span")?.textContent ?? "").trim() !== "0/15",
      null,
      { timeout: 30000 },
    );
    await waitIdle(page);
    const progress = await progressText(page);
    const log = await page.locator(".log").innerText();
    const judgeDelta = decisions - before.decisions;
    const convDelta = conversationCalls - before.conversationCalls;

    assert.equal(progress, "1/15", `自动核对后进度应为 1/15，实际 ${progress}`);
    assert.equal(judgeDelta, 1, `判定调用应恰好 1 次，实际 ${judgeDelta}`);
    assert.equal(convDelta, 1, `对话模型调用应 1 次，实际 ${convDelta}`);
    assert.equal(verifyRequests.length, 1, `应只有一次自动核对请求，实际 ${verifyRequests.length}`);
    assert.match(String(verifyRequests[0].clientTurnId), /^chat_/, "自动核对请求 ID 必须是 chat_<clientTurnId>");
    assert.ok(verifyRequests[0].target, "自动核对请求缺少 target");
    // 脱敏没有被放宽：界面上不能出现未认识 NPC 的真名，只能出现外貌占位名
    assert.ok(!log.includes("陈默"), "界面出现了未认识 NPC 真名（隐私回退）");
    assert.ok(log.includes("背着单肩包"), "界面没有出现脱敏后的外貌占位名，无法证明走了脱敏链路");
    await shot(page, "a-masked-auto-verify.png");
    Object.assign(result, {
      pass: true,
      progress,
      judgeDelta,
      convDelta,
      verifyRequestId: verifyRequests[0].clientTurnId,
      uiShowsMaskedEcho: log.includes("背着单肩包") && !log.includes("陈默"),
    });
  } catch (e) {
    noteFailure(result.name, e);
    result.error = e instanceof Error ? e.message : String(e);
    await shot(page, "a-masked-auto-verify-failed.png").catch(() => {});
  } finally {
    await page.close();
  }
  return result;
}

// ------------------------------------------------------------------ 场景 B：P1-1 目标沉默不推进
async function caseSilentNoAdvance(browser) {
  const page = await newPage(browser);
  const result = { name: "B: 目标 NPC 沉默不得误推进（P1-1）", pass: false };
  try {
    const { room } = await prepareRoom(page);
    let verifyCount = 0;
    page.on("request", (r) => {
      if (r.url().endsWith("/story/verify")) verifyCount += 1;
    });
    const before = { decisions, conversationCalls };
    replies = null; // 所有 NPC 一律沉默
    const sent = await sendAddressed(page, "我把工作证给你看，她今晚是在这里值班吗？");
    assert.equal(sent.status, 200, `会话接口 HTTP ${sent.status}`);
    // 给自动核对留出足够时间（followUp 会先刷新 /story 再决定）
    await page.waitForTimeout(3500);
    await waitIdle(page);
    const progress = await progressText(page);
    assert.equal(progress, "0/15", `NPC 沉默却推进了剧情：${progress}`);
    assert.equal(decisions - before.decisions, 0, "NPC 沉默却调用了判定");
    assert.equal(verifyCount, 0, "NPC 沉默却发出了核对请求");
    // 手动核对仍然可用（修复不得砍掉手动功能）
    const toggle = page.locator(".verify-toggle");
    assert.equal(await toggle.count(), 1, "缺少「核对证据」手动核对开关");
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true", "手动核对开关没切换");
    await toggle.click();
    await shot(page, "b-silent-no-advance.png");
    Object.assign(result, {
      pass: true,
      progress,
      judgeDelta: decisions - before.decisions,
      verifyCount,
      manualVerifyToggle: true,
    });
  } catch (e) {
    noteFailure(result.name, e);
    result.error = e instanceof Error ? e.message : String(e);
    await shot(page, "b-silent-no-advance-failed.png").catch(() => {});
  } finally {
    await page.close();
  }
  return result;
}

// ------------------------------------------------------------------ 场景 C：P1-2 断流重试触发自动核对
async function caseRetryAutoVerify(browser) {
  const page = await newPage(browser);
  const result = { name: "C: 断流同 ID 重试后自动核对（P1-2）", pass: false };
  try {
    const { room } = await prepareRoom(page);
    const verifyRequests = [];
    const conversationRequests = [];
    page.on("request", (r) => {
      if (r.url().endsWith("/story/verify")) {
        try {
          verifyRequests.push(JSON.parse(r.postData() ?? "{}"));
        } catch {
          verifyRequests.push({});
        }
      }
      if (r.url().endsWith("/conversation") && r.method() === "POST") {
        try {
          conversationRequests.push(JSON.parse(r.postData() ?? "{}"));
        } catch {
          conversationRequests.push({});
        }
      }
    });
    // 第一次 /conversation：服务端照常处理（已提交），但把响应体截断 → 前端看到 EOF（未确认）
    let truncated = false;
    await page.route("**/api/v1/rooms/*/conversation", async (route) => {
      const request = route.request();
      if (request.method() !== "POST" || truncated) return route.continue();
      truncated = true;
      const response = await route.fetch();
      // 只回空 body：让浏览器看到 SSE 在 commit 前就 EOF（前端判“未确认”），服务端其实已提交
      await route.fulfill({ status: response.status(), headers: { "content-type": "text/event-stream" }, body: "" });
    });

    const before = { decisions, conversationCalls };
    replies = { [LIN]: { target: room.actorId, content: "那晚值班的人换了。" } };
    const sent = await sendAddressed(page, "我把工作证给你看，她今晚是在这里值班吗？");
    assert.equal(sent.status, 200, `会话接口 HTTP ${sent.status}`);
    await page.locator(".btn.retry").waitFor({ timeout: 25000 });
    const afterBreak = { decisions, verify: verifyRequests.length };
    assert.equal(afterBreak.verify, 0, "断流时不该已经发出核对请求");
    await shot(page, "c-retry-before.png");

    await page.locator(".btn.retry").click();
    await page.waitForFunction(
      () => (document.querySelector(".investigation-heading span")?.textContent ?? "").trim() !== "0/15",
      null,
      { timeout: 30000 },
    );
    await waitIdle(page);
    const progress = await progressText(page);
    const judgeDelta = decisions - before.decisions;
    const convDelta = conversationCalls - before.conversationCalls;
    const clientTurnIds = conversationRequests.map((b) => b.clientTurnId);

    assert.equal(progress, "1/15", `重试成功后应自动核对到 1/15，实际 ${progress}`);
    assert.equal(judgeDelta, 1, `判定调用应恰好 1 次，实际 ${judgeDelta}`);
    assert.equal(convDelta, 1, `同 ID 重试不得重复调用对话模型，实际 ${convDelta}`);
    assert.equal(conversationRequests.length, 2, `应有两次 /conversation 请求（首发 + 重试），实际 ${conversationRequests.length}`);
    assert.equal(new Set(clientTurnIds).size, 1, `重试必须复用同一 clientTurnId，实际 ${JSON.stringify(clientTurnIds)}`);
    assert.equal(verifyRequests.length, 1, `重试成功后应只有一次自动核对，实际 ${verifyRequests.length}`);
    assert.equal(verifyRequests[0].clientTurnId, `chat_${clientTurnIds[0]}`, "自动核对请求 ID 必须是 chat_<同一 clientTurnId>");
    await shot(page, "c-retry-after.png");
    Object.assign(result, {
      pass: true,
      progress,
      judgeDelta,
      convDelta,
      clientTurnIds,
      verifyRequestId: verifyRequests[0].clientTurnId,
    });
  } catch (e) {
    noteFailure(result.name, e);
    result.error = e instanceof Error ? e.message : String(e);
    await shot(page, "c-retry-failed.png").catch(() => {});
  } finally {
    await page.close();
  }
  return result;
}

async function main() {
  await mkdir(DATA_DIR, { recursive: true });
  const booted = await bootApp();
  app = booted.server;
  deps = booted.created;
  const webBoot = await bootWeb(`http://127.0.0.1:${booted.port}`);
  web = webBoot.server;
  webUrl = webBoot.url;
  const browser = await launchBrowser();
  const results = [];
  try {
    for (const scenario of [caseMaskedAutoVerify, caseSilentNoAdvance, caseRetryAutoVerify]) {
      results.push(await scenario(browser));
    }
  } finally {
    await browser.close();
    try {
      deps.ambient?.stop?.();
      deps.simClock?.stop?.();
    } catch {}
    await web?.close?.();
    await app?.close?.();
    await cp(DATA_DIR, join(OUT_DIR, "data-copy"), { recursive: true }).catch(() => {});
  }
  const summary = {
    at: new Date().toISOString(),
    baseline: { commit: "6804a0a", branch: "codex/closed-stacks-recovery" },
    cases: results,
    decisions,
    conversationCalls,
    pageErrors,
    http5xx,
    failures,
    shots,
    pass: failures.length === 0 && results.every((r) => r.pass) && pageErrors.length === 0 && http5xx.length === 0,
  };
  await writeFile(join(OUT_DIR, "run.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.pass) {
    console.error("[E2E] FAILED");
    process.exitCode = 1;
  } else {
    console.log("[E2E] ALL PASS");
  }
}

await main();
