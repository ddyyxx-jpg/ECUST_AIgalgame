/**
 * #184：旧剧本残留清理后的共享资源隔离回归。
 *
 * 用真实 createApp/registerRoutes/FileStore + 本地临时档 + 模型替身，不触碰真实数据：
 * - 《闭架》新房 / 换场 / 重启后：NPC 提示词与 v1 回合不注入通用 lorebook；
 * - 《闭架》/map 只列 story.json 的地点与 sceneNotes，不出现沙盒旧角色/旧场景描述；
 * - map 模块的 look facts 同口径；
 * - 沙盒房间仍保留旧角色、旧地图与 lorebook（不误删通用能力）。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import type { LlmRequest, LlmResult } from "../../../packages/shared/src/contract/types.ts";
import { closedKnowledge, closedProfiles, closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_i184_isolation" };
const OLD_CAST = ["周明远", "马骁", "严守一", "金满堂", "白晓通", "卢铁", "周主席", "金算盘", "白打听", "铁头", "马大嘴"];
const OLD_MAP = ["图文信息中心", "第一食堂", "番茄炒蛋", "实验楼", "马骁总在收盘处转悠"];
const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;

afterAll(() => {
  if (prevScan === undefined) delete process.env.GALGAME_GOSSIP_SCAN_MS;
  else process.env.GALGAME_GOSSIP_SCAN_MS = prevScan;
  vi.restoreAllMocks();
});

function config(dataDir: string): ServerConfig {
  return {
    port: 0, host: "127.0.0.1", dataDir, contentDir: "content", adminToken: "test", trustUserHeader: true,
    llm: { baseUrl: "", model: "mock", apiKey: "", timeoutMs: 1000 },
    audit: { baseUrl: "", model: "", apiKey: "", timeoutMs: 1000 },
  };
}

type Call = { req: LlmRequest; prompt: string };
interface Fx {
  app: FastifyInstance;
  roomId: string;
  actorId: string;
  calls: Call[];
  path: string;
  close: () => Promise<void>;
}

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const calls: Call[] = [];
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req): Promise<LlmResult> => {
    const raw = JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", ...(req.actorId ? { speaker: req.actorId } : {}), target: "林晓", content: "收到。" },
      narrative: "灯光落在桌面上。", dialogue: "", proposals: [], memory: [],
    });
    calls.push({ req, prompt: req.messages.map((m) => `${m.role}:\n${m.content}`).join("\n\n") });
    return { raw, json: JSON.parse(raw), usage: { promptTokens: 1, completionTokens: 1, calls: 1 }, model: "mock", latencyMs: 0 };
  });
  const app = Fastify();
  registerRoutes(app, deps);
  let roomId = reused?.roomId;
  let actorId = reused?.actorId;
  if (!roomId) {
    const res = await app.inject({
      method: "POST", url: "/api/v1/rooms", headers,
      payload: { mode: "solo", scenarioId: closedStacks.scenarioId },
    });
    expect(res.statusCode, res.body).toBe(200);
    ({ roomId, actorId } = res.json<{ roomId: string; actorId: string }>());
  }
  if (!roomId || !actorId) throw new Error("room missing");
  return {
    app, roomId, actorId, calls, path: `/api/v1/rooms/${roomId}`,
    close: async () => { spy.mockRestore(); await app.close(); },
  };
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}
async function get(f: Fx, url: string) {
  return f.app.inject({ method: "GET", url, headers });
}
async function move(f: Fx, locId: string): Promise<void> {
  const res = await post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json<{ ok: boolean }>().ok, res.body).toBe(true);
}
async function talkPrompt(f: Fx, npcId: string, content = "你好"): Promise<string> {
  const before = f.calls.length;
  const res = await post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId: `iso-${npcId}-${Date.now()}-${f.calls.length}`,
    utterance: { id: `utt_${npcId}_${f.calls.length}`, mode: "addressed", target: npcId, content },
  });
  expect(res.statusCode, res.body).toBe(200);
  const mine = f.calls.slice(before).filter((call) => call.req.actorId === npcId);
  expect(mine.length, `no model call for ${npcId}: ${res.body}`).toBeGreaterThan(0);
  return mine[0]!.prompt;
}

function expectNoOldResidue(text: string, label: string): void {
  for (const word of [...OLD_CAST, ...OLD_MAP, "【世界设定·关键词触发】", "23:30", "22:00"]) {
    expect(text, `${label} 不应含旧沙盒内容「${word}」`).not.toContain(word);
  }
}

function expectStoryMap(body: string): void {
  const map = JSON.parse(body) as {
    ok: boolean;
    map: { scenes: Array<{ id: string; name: string; desc: string; links: unknown[]; residentNpcIds: string[] }>; published: string[] };
  };
  expect(map.ok).toBe(true);
  const expected = [...closedStacks.setting.locs].map((loc) => loc.id).sort();
  expect(map.map.scenes.map((scene) => scene.id).sort()).toEqual(expected);
  for (const scene of map.map.scenes) {
    const loc = closedStacks.setting.locs.find((entry) => entry.id === scene.id)!;
    expect(scene.name, scene.id).toBe(loc.name);
    expect(scene.desc, scene.id).toBe(closedStacks.setting.sceneNotes[scene.id] ?? "");
    expect(scene.links, scene.id).toEqual([]);
    expect(scene.residentNpcIds, scene.id).toEqual([]);
  }
  expect(map.map.published).toEqual([]);
  for (const word of [...OLD_CAST, ...OLD_MAP]) expect(body, `/map 旧内容「${word}」`).not.toContain(word);
}

it("#184 人物档案与剧情 traits 一致，旧剧本旧称/旧设定不再残留在《闭架》数据", () => {
  for (const cast of closedStacks.setting.npcs) {
    const profile = closedProfiles.find((entry) => entry.id === cast.id);
    expect(profile, cast.id).toBeDefined();
    expect(cast.traits, cast.id).toEqual(profile!.traits);
  }
  const oldTitles = ["周主席", "金算盘", "白打听", "铁头", "马大嘴", "周明远", "马骁", "严守一", "金满堂", "白晓通", "卢铁"];
  const blob = JSON.stringify({ story: closedStacks, profiles: closedProfiles, knowledge: closedKnowledge });
  for (const word of oldTitles) expect(blob, `旧剧本残留「${word}」`).not.toContain(word);
  const ma = closedKnowledge.find((entry) => entry.npcId === "npc_closed_ma")!;
  expect(ma.persona?.traits).toEqual(["嘴碎", "怕担责"]);
  expect(closedProfiles.find((entry) => entry.id === "npc_closed_ma")!.line).not.toContain("钱");
});

it("#184 行为 persona 保留行为特征，不把身份标签当性格", () => {
  const identityLabels = ["林馆员", "顾老师", "陈默", "陆馆长", "老赵", "老许", "老孙"];
  const preserved: Record<string, string[]> = {
    npc_closed_lin: ["话少", "守规矩"],
    npc_closed_yan: ["讲版本学", "怕查旧账"],
    npc_closed_ma: ["嘴碎", "怕担责"],
    npc_closed_zhou: ["场面话满分", "圆滑"],
    npc_closed_jin: ["认钱不认人", "收旧书"],
    npc_closed_bai: ["只认证据", "老刑警"],
    npc_closed_lu: ["怕丢工作", "嘴硬心软"],
  };
  for (const entry of closedKnowledge) {
    expect(entry.persona?.traits.length, entry.npcId).toBeGreaterThan(0);
    for (const label of identityLabels) expect(entry.persona!.traits, entry.npcId).not.toContain(label);
    expect(entry.persona!.traits, entry.npcId).toEqual(expect.arrayContaining(preserved[entry.npcId] ?? []));
    const cast = closedStacks.setting.npcs.find((npc) => npc.id === entry.npcId)!;
    const profile = closedProfiles.find((p) => p.id === entry.npcId)!;
    expect(cast.traits, entry.npcId).toEqual(profile.traits);
  }
});

it("#184 《闭架》新房/换场/重启：NPC 提示词与地图隔离沙盒 lorebook 和旧角色", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-i184-closed-"));
  let f = await boot(dataDir);
  try {
    const map = await get(f, `${f.path}/map`);
    expectStoryMap(map.body);

    const state = await get(f, `${f.path}/state`);
    for (const id of ["npc_zhou", "npc_lin", "npc_ma", "npc_yan", "npc_jin", "npc_bai", "npc_lu"]) {
      expect(state.body, `/state 不应含旧角色 ${id}`).not.toContain(`"${id}"`);
    }
    const gallery = await get(f, `${f.path}/gallery`);
    for (const id of ["npc_zhou", "npc_lin", "npc_ma", "npc_yan", "npc_jin", "npc_bai", "npc_lu"]) {
      expect(gallery.body, `/gallery 不应含旧角色 ${id}`).not.toContain(id);
    }

    // 换场：图书馆（关键词会命中通用 lorebook 的“图书馆/闭馆”）
    await move(f, "loc_library");
    const linPrompt = await talkPrompt(f, "npc_closed_lin", "图书馆几点闭馆？");
    expectNoOldResidue(linPrompt, "林静提示词");
    expect(linPrompt).toContain("图书馆一楼流通台");

    // 换场：一食堂（旧地图描述含“马骁/番茄炒蛋”，旧 look 链接含“跟马骁拼桌”）
    await move(f, "loc_canteen");
    const maPrompt = await talkPrompt(f, "npc_closed_ma", "今天食堂吃什么？");
    expectNoOldResidue(maPrompt, "陈默提示词");
    expect(maPrompt).toContain("一食堂小卖部");

    const look = await post(f, `${f.path}/turns`, { actorId: f.actorId, input: "看看", clientTurnId: "iso-look-canteen" });
    expect(look.statusCode, look.body).toBe(200);
    expect(look.body).toContain("一食堂小卖部");
    for (const word of ["马骁", "番茄炒蛋", "可做：一食堂·小卖部", "可做：跟马骁拼桌", "图文信息中心"]) {
      expect(look.body, `v1 look 不应含旧沙盒内容「${word}」`).not.toContain(word);
    }
    const lookPrompt = f.calls.filter((call) => call.req.actorId === f.actorId).map((call) => call.prompt).join("\n");
    expectNoOldResidue(lookPrompt, "v1 回合提示词");

    // 重启：同一房间重新 createApp，再换场/对话/读地图
    const { roomId, actorId } = f;
    await f.close();
    f = await boot(dataDir, { roomId, actorId });
    const mapAfter = await get(f, `${f.path}/map`);
    expectStoryMap(mapAfter.body);
    await move(f, "loc_library");
    const afterRestart = await talkPrompt(f, "npc_closed_lin", "重启后还记得图书馆几点闭馆吗？");
    expectNoOldResidue(afterRestart, "重启后林静提示词");
    expect(afterRestart).toContain("图书馆一楼流通台");
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("#184 沙盒房间仍保留旧角色、旧地图与通用 lorebook", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-i184-sandbox-"));
  let f = await boot(dataDir);
  try {
    // 用独立沙盒房（不带 scenarioId）：旧角色来自 canon/world.json。
    const created = await post(f, "/api/v1/rooms", { mode: "solo" });
    expect(created.statusCode, created.body).toBe(200);
    const { roomId, actorId } = created.json<{ roomId: string; actorId: string }>();
    const sandbox = { ...f, roomId, actorId, path: `/api/v1/rooms/${roomId}` };
    const state = await get(sandbox, `${sandbox.path}/state`);
    for (const id of ["npc_zhou", "npc_lin", "npc_ma", "npc_yan", "npc_jin", "npc_bai", "npc_lu"]) {
      expect(state.body, `沙盒应保留旧角色 ${id}`).toContain(`"${id}"`);
    }
    const map = await get(sandbox, `${sandbox.path}/map`);
    expect(map.body).toContain("图文信息中心");
    expect(map.body).toContain("马骁");
    expect(map.body).toContain("loc_teaching_a");

    await move(sandbox, "loc_library");
    const prompt = await talkPrompt(sandbox, "npc_lin", "图书馆几点闭馆？");
    expect(prompt).toContain("【世界设定·关键词触发】");
    expect(prompt).toContain("22:00");
    expect(prompt).toContain("林静");
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
