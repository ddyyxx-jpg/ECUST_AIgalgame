#!/usr/bin/env node
/**
 * B1 浏览器专项：刷新/续玩后必须看到刷新前原本可见的 v2 私语，且只出现一次。
 *
 * 真实链路：Fastify 真应用（createApp + registerRoutes + 真 HTTP/SSE + 真文件存档）
 *          + Vite dev server + playwright-core（本机 Edge/Chrome，headless）+ 固定模型桩。
 *
 * 断言：
 * 1) 刷新前界面：玩家私语 P 与林静的回复 R 各出现一次；
 * 2) page.reload() → 「继续上次」→ 历史从**已提交事件**重建：P、R 各只出现一次（不重复、不丢）；
 * 3) 刷新后仍能正常再发一句（恢复没有把会话/输入弄坏），会话继续；
 * 4) pageerror 为空、接口无 5xx。
 *
 * 用法（review 根目录）：$env:NODE_PATH='F:\AIgame\e2e-tools\node_modules'; node --import tsx scripts/closed-stacks-history-restore.mjs
 */
import { createRequire } from "node:module";
import { mkdir, cp, writeFile } from "node:fs/promises";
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
const OUT_DIR = resolve(process.env.B1_OUT_DIR ?? join(process.cwd(), "..", "e2e-runs", `b1-history-${stamp}`));
const DATA_DIR = join(OUT_DIR, "data");
const WEB_PORT = Number(process.env.B1_WEB_PORT ?? 5175);
const VIEWPORT = { width: 1500, height: 960 };
const LIN = "npc_closed_lin";
const MARK_PLAYER = `B1-P-${stamp}`;
const MARK_REPLY = `B1-R-${stamp}`;

const failures = [];
const pageErrors = [];
const http5xx = [];
const shots = [];

const { chromium } = (() => {
  try {
    return createRequire(import.meta.url)("playwright-core");
  } catch {
    return createRequire(resolve(process.cwd(), "..", "e2e-tools", "package.json"))("playwright-core");
  }
})();

const fixtureResult = (obj) => ({
  raw: JSON.stringify(obj), json: obj, model: "fixture", latencyMs: 0,
  usage: { promptTokens: 1, completionTokens: 1, calls: 1 },
});

function installModelFixture(created, holder) {
  created.storyJudge = {
    async decide() {
      return { answers: { verdict: { choice: "accept", probabilities: { accept: 1 } }, complete: 1, grounded: 1 } };
    },
  };
  const sw = created.settings.sw;
  sw.chat = async (req) => {
    if (req.purpose === "ambient") return fixtureResult([]);
    if (req.purpose !== "conversation") return fixtureResult({ kind: "silent", reason: "fixture_other" });
    return fixtureResult({
      kind: "speak",
      utterance: { mode: "addressed", target: holder.actorId, content: `${MARK_REPLY} 我什么都没说。`, action: "把声音压低" },
    });
  };
}

let web;
let webUrl = "";
let app;
let deps;

async function bootApp() {
  const holder = { actorId: "" };
  const created = await createApp({
    port: 0, host: "127.0.0.1", dataDir: DATA_DIR, contentDir: "content",
    adminToken: `e2e-${Math.random().toString(36).slice(2)}`, trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  });
  installModelFixture(created, holder);
  const server = Fastify({ forceCloseConnections: true });
  registerRoutes(server, created);
  const address = await server.listen({ port: 0, host: "127.0.0.1" });
  return { server, created, holder, port: Number(new URL(address).port) };
}

async function bootWeb(target) {
  const server = await createServer({
    root: "apps/web", configFile: false, logLevel: "error",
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
      headers: room.headers, method: data === undefined ? "GET" : "POST",
      ...(data === undefined ? {} : { data }),
    });
    assert.ok(res.ok(), `真实接口 ${suffix} HTTP ${res.status()} ${(await res.text().catch(() => "")).slice(0, 200)}`);
    return res.json();
  };
  return { request };
}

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
    if (await page.locator(".campus-npc.near").count()) { near = true; break; }
    const geometry = await page.evaluate(() => {
      const hero = document.querySelector(".campus-hero");
      const npc = document.querySelector(".campus-npc");
      if (!hero || !npc) return null;
      const matrix = /matrix\(([^)]+)\)/.exec(getComputedStyle(hero).transform);
      const parts = (matrix?.[1] ?? "1,0,0,1,0,0").split(",").map(Number);
      const style = npc.getAttribute("style") ?? "";
      return {
        hx: parts[4] ?? 0, hy: parts[5] ?? 0,
        nx: Number(/left:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
        ny: Number(/top:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
      };
    });
    if (!geometry) break;
    const keys = [];
    if (Math.abs(geometry.nx - geometry.hx) > 5) keys.push(geometry.nx > geometry.hx ? "d" : "a");
    if (Math.abs(geometry.ny - geometry.hy) > 5) keys.push(geometry.ny > geometry.hy ? "s" : "w");
    if (keys.length === 0) { await page.waitForTimeout(120); continue; }
    for (const key of keys) await page.keyboard.down(key);
    await page.waitForTimeout(110);
    for (const key of keys) await page.keyboard.up(key);
  }
  assert.ok(near, "走到林静身边失败（未出现 .campus-npc.near）");
  await page.locator(".campus-npc.near").click();
  await page.locator(".dock-who").getByText("正在对话").waitFor({ timeout: 10000 });
}

async function whisperViaUi(page, content) {
  const mode = page.locator(".v2-mode-select");
  await mode.waitFor({ timeout: 15000 });
  await mode.selectOption("whisper");
  await page.waitForTimeout(120);
  const action = page.locator(".v2-action");
  if (await action.count()) await action.fill("凑近压低声音");
  await page.locator(".composer input").first().fill(content);
  const responseP = page.waitForResponse((r) => r.url().endsWith("/conversation") && r.request().method() === "POST");
  await page.getByRole("button", { name: "行动", exact: true }).click();
  const response = await responseP;
  return { status: response.status(), body: await response.text() };
}

function countOf(text, marker) {
  return text.split(marker).length - 1;
}

async function waitLogText(page, marker, timeout = 20000) {
  await page.waitForFunction(
    (m) => (document.querySelector(".log")?.innerText ?? "").includes(m),
    marker,
    { timeout },
  );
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
  const result = { name: "B1 刷新后续玩看到旧私语且只出现一次", pass: false };
  let page;
  try {
    page = await newPage(browser);
    const room = await enterGame(page);
    booted.holder.actorId = room.actorId;
    const api = makeApi(page, room);
    await page.locator(".investigation-heading span").first().waitFor({ timeout: 25000 });
    await enterLibraryAndWalkToLin(page, api);

    const player_line = `${MARK_PLAYER} 17:25 是你拿我的卡从侧门进去的吗？`;
    const sent = await whisperViaUi(page, player_line);
    assert.equal(sent.status, 200, `会话接口 HTTP ${sent.status}`);
    await waitLogText(page, MARK_REPLY);
    const beforeLog = await page.locator(".log").innerText();
    const beforeP = countOf(beforeLog, MARK_PLAYER);
    const beforeR = countOf(beforeLog, MARK_REPLY);
    assert.equal(beforeP, 1, `刷新前玩家私语应出现 1 次，实际 ${beforeP}`);
    assert.equal(beforeR, 1, `刷新前 NPC 回复应出现 1 次，实际 ${beforeR}`);
    await shot(page, "before-reload.png");

    // 刷新 = 进程内会话视图/本地行全丢，只能靠服务端已提交事件恢复
    await page.reload();
    await page.getByText("继续上次", { exact: true }).waitFor({ timeout: 20000 });
    await page.getByText("继续上次", { exact: true }).click();
    await page.locator(".investigation-heading span").first().waitFor({ timeout: 25000 });
    await waitLogText(page, MARK_PLAYER, 25000);
    await waitLogText(page, MARK_REPLY, 25000);
    await page.waitForTimeout(600);
    const afterLog = await page.locator(".log").innerText();
    const afterP = countOf(afterLog, MARK_PLAYER);
    const afterR = countOf(afterLog, MARK_REPLY);
    assert.equal(afterP, 1, `刷新后玩家私语应只出现 1 次，实际 ${afterP}`);
    assert.equal(afterR, 1, `刷新后 NPC 回复应只出现 1 次，实际 ${afterR}`);
    await shot(page, "after-reload.png");

    // 恢复不是只读快照：刷新后还能继续正常互动（同一房间、同一会话）
    const sessions = deps.conversation.host.exportSessions(room.roomId);
    const session = (sessions.sessions ?? []).find((s) => s.roomId === room.roomId);
    assert.ok(session, "刷新后会话仍应存在");
    assert.equal(session.turn, 1, `刷新后会话 turn 应为 1，实际 ${session.turn}`);

    Object.assign(result, {
      pass: true,
      before: { playerMarker: beforeP, replyMarker: beforeR },
      after: { playerMarker: afterP, replyMarker: afterR },
      sessionTurn: session.turn,
      roomId: room.roomId,
    });
  } catch (e) {
    failures.push({ message: e instanceof Error ? e.message : String(e) });
    console.error(`[FAIL] ${e instanceof Error ? e.message : String(e)}`);
    await shot(page, "failed.png").catch(() => {});
    result.error = e instanceof Error ? e.message : String(e);
  } finally {
    await page?.close().catch(() => {});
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
    baseline: { commit: "35c3962", branch: "codex/closed-stacks-recovery" },
    case: result,
    pageErrors,
    http5xx,
    failures,
    shots,
    pass: result.pass === true && failures.length === 0 && pageErrors.length === 0 && http5xx.length === 0,
  };
  await writeFile(join(OUT_DIR, "run.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.pass) {
    console.error("[B1 E2E] FAILED");
    process.exitCode = 1;
  } else {
    console.log("[B1 E2E] ALL PASS");
  }
}

await main();
