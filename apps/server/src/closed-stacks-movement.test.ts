/**
 * 《闭架》实际移动权限收口（#184/#188 后续）。
 *
 * 真实 createApp/FileStore/HTTP + 引擎 Arbiter 实际入口：
 * - 未安装的沙盒场景（含规划/在建）在闭架房按不存在的场景拒绝，不懒安装、不推进回合；
 * - 已安装的旧沙盒地点与用户发布场景同样拒绝，状态、位置、剧情进度不变，重启后仍拒绝；
 * - 错误不回显沙盒场景名/描述/id；
 * - 剧本合法多跳移动仍可用；沙盒房间的原地移动与用户场景安装保持原样。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, expect, it, vi } from "vitest";
import type {
  Envelope,
  LlmRequest,
  LlmResult,
  Proposal,
  Store,
  WorldState,
} from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import worldMapJson from "../../../content/modules/map/data/world_map.json" with { type: "json" };
import { createApp, type App } from "./bootstrap.ts";
import type { ServerConfig } from "./config.ts";
import { LlmSwitch } from "./llm-switch.ts";
import { registerRoutes } from "./routes.ts";

const headers = { origin: "https://galgame.test", "x-user-id": "u_closed_movement" };
const prevScan = process.env.GALGAME_GOSSIP_SCAN_MS;
const STORY_IDS = new Set(closedStacks.setting.locs.map((loc) => loc.id));
const SANDBOX_SCENES = (worldMapJson as { scenes: Array<{ id: string; name: string; desc: string }> }).scenes
  .filter((scene) => !STORY_IDS.has(scene.id));
const LEGACY_ID = "loc_teaching_a";
const LEGACY_NAME = "教学 A 楼";
const USER_SCENE = {
  id: "loc_user_secret",
  name: "沙盒秘密水房",
  desc: "只属于沙盒的秘密描述",
  anchorLocId: "loc_library",
};
const USER_SCENE_ID = USER_SCENE.id;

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

interface Fx {
  app: FastifyInstance;
  deps: App;
  roomId: string;
  actorId: string;
  path: string;
  close: () => Promise<void>;
}

async function boot(dataDir: string, reused?: { roomId: string; actorId: string }): Promise<Fx> {
  process.env.GALGAME_GOSSIP_SCAN_MS = "0";
  const deps = await createApp(config(dataDir));
  const sw = (deps.settings as unknown as { sw: LlmSwitch }).sw;
  const spy = vi.spyOn(sw, "chat").mockImplementation(async (req: LlmRequest): Promise<LlmResult> => {
    const raw = JSON.stringify({
      kind: "speak",
      utterance: { mode: "addressed", ...(req.actorId ? { speaker: req.actorId } : {}), target: "林晓", content: "收到。" },
      narrative: "灯光落在桌面上。", dialogue: "", proposals: [], memory: [],
    });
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
    app, deps, roomId, actorId, path: `/api/v1/rooms/${roomId}`,
    close: async () => { spy.mockRestore(); await app.close(); },
  };
}

async function post(f: Fx, url: string, payload: unknown) {
  return f.app.inject({ method: "POST", url, headers, payload: payload as Record<string, unknown> });
}
async function get(f: Fx, url: string) {
  return f.app.inject({ method: "GET", url, headers });
}
async function travel(f: Fx, locId: string) {
  return post(f, `${f.path}/map/travel`, { actorId: f.actorId, locId });
}

async function lastSeq(store: Store, roomId: string): Promise<number> {
  const events = await store.events(roomId, 0);
  return events.at(-1)?.seq ?? 0;
}

/** 只比较移动权限相关的权威状态；忽略房间活动时间等旁路字段。 */
function movementCore(state: WorldState): string {
  return JSON.stringify({
    entities: state.entities,
    links: state.links,
    scene: state.room.scene,
    members: state.room.members,
    clock: state.clock,
    plots: state.plots,
    moduleState: state.moduleState,
  });
}

function expectStoryMap(body: string, forbidden: string[] = []): void {
  const payload = JSON.parse(body) as {
    ok: boolean;
    map: { scenes: Array<{ id: string; name: string }>; published: string[] };
  };
  expect(payload.ok).toBe(true);
  expect(payload.map.scenes.map((scene) => scene.id).sort()).toEqual([...STORY_IDS].sort());
  for (const scene of payload.map.scenes) {
    expect(scene.name).toBe(closedStacks.setting.locs.find((loc) => loc.id === scene.id)!.name);
  }
  expect(payload.map.published).toEqual([]);
  for (const word of forbidden) expect(body).not.toContain(word);
}

async function expectRejectedClosed(f: Fx, locId: string, forbidden: string[]): Promise<string> {
  const before = await f.deps.store.snapshot(f.roomId);
  const seqBefore = await lastSeq(f.deps.store, f.roomId);
  const res = await travel(f, locId);
  expect(res.statusCode, res.body).toBe(200);
  const body = res.json<{ ok: boolean; code?: string }>();
  expect(body.ok, `闭架房不应进入 ${locId}: ${res.body}`).toBe(false);
  expect(body.code, res.body).toBe("E_SCENE_NOT_FOUND");
  for (const word of forbidden) expect(res.body, `${locId} 的错误不应回显「${word}」`).not.toContain(word);
  const after = await f.deps.store.snapshot(f.roomId);
  expect(movementCore(after)).toBe(movementCore(before));
  expect(await lastSeq(f.deps.store, f.roomId)).toBe(seqBefore);
  return res.body;
}

async function writeUserScene(dataDir: string): Promise<void> {
  await mkdir(join(dataDir, "map"), { recursive: true });
  await writeFile(join(dataDir, "map", "published.json"), JSON.stringify({
    schemaVersion: 1,
    scenes: [{
      ...USER_SCENE,
      tags: ["沙盒"],
      x: 120,
      y: 220,
      status: "built",
      category: "other",
      links: [],
      dialogues: [],
      publishedAt: 1,
    }],
  }), "utf8");
}

async function applyOps(f: Fx, ops: Proposal[]): Promise<void> {
  const seq = (await lastSeq(f.deps.store, f.roomId)) + 1;
  const cause: Envelope = {
    v: 1,
    id: `evt_legacy_${f.roomId}_${seq}`,
    roomId: f.roomId,
    seq,
    ts: Date.now(),
    actorId: "system",
    type: "room.bootstrap",
    payload: {},
  };
  const applied = await f.deps.arbiter.apply(f.roomId, ops, cause);
  expect(applied.rejected).toEqual([]);
}

async function stageLegacySandboxLoc(f: Fx): Promise<void> {
  const ops: Proposal[] = [
    {
      op: "entity.create",
      args: {
        id: LEGACY_ID,
        kind: "loc",
        name: LEGACY_NAME,
        attrs: { coord_x: 1, coord_y: 2 },
        tags: [],
        origin: "seed",
        canon: false,
      },
      reason: "测试预置旧沙盒地点",
    },
    { op: "link.create", args: { kind: "located_in", from: "loc_teaching_1", to: LEGACY_ID }, reason: "测试预置旧沙盒通路" },
    { op: "link.create", args: { kind: "located_in", from: LEGACY_ID, to: "loc_teaching_1" }, reason: "测试预置旧沙盒通路" },
  ];
  await applyOps(f, ops);
}

/** 模拟更新前已越界存档：玩家位于遗留沙盒地点，房间镜头与该点一致。 */
async function movePlayerTo(f: Fx, locId: string): Promise<void> {
  await applyOps(f, [
    { op: "move.to", args: { actorId: f.actorId, locId }, reason: "测试旧档越界移动" },
    { op: "scene.set", args: { locId, presentIds: [f.actorId] }, reason: "测试旧档越界镜头" },
  ]);
  const state = await f.deps.store.snapshot(f.roomId);
  expect(state.room.scene.locId).toBe(locId);
  expect(state.links.find((l) => l.kind === "located_in" && l.from === f.actorId)?.to).toBe(locId);
}

it("闭架房拒绝全部未安装沙盒场景（含规划/在建），不安装不移动；剧本多跳仍可走", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-move-"));
  const f = await boot(dataDir);
  try {
    expectStoryMap((await get(f, `${f.path}/map`)).body);
    const before = await f.deps.store.snapshot(f.roomId);

    for (const scene of SANDBOX_SCENES) {
      await expectRejectedClosed(f, scene.id, [scene.id, scene.name, scene.desc]);
      expect((await f.deps.store.snapshot(f.roomId)).entities[scene.id]).toBeUndefined();
    }
    const afterRejects = await f.deps.store.snapshot(f.roomId);
    expect(movementCore(afterRejects)).toBe(movementCore(before));
    expectStoryMap((await get(f, `${f.path}/map`)).body, [LEGACY_NAME, USER_SCENE.name]);

    const startLoc = before.room.scene.locId;
    const target = startLoc === "loc_library" ? "loc_health" : "loc_library";
    const moved = await travel(f, target);
    expect(moved.statusCode, moved.body).toBe(200);
    const payload = moved.json<{ ok: boolean; scene: { id: string; name: string }; map: { player: { locId: string } } }>();
    expect(payload.ok, moved.body).toBe(true);
    expect(payload.scene.id).toBe(target);
    expect(payload.scene.name).toBe(closedStacks.setting.locs.find((loc) => loc.id === target)!.name);
    expect(payload.map.player.locId).toBe(target);
    expectStoryMap((await get(f, `${f.path}/map`)).body, [LEGACY_NAME, USER_SCENE.name]);
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("闭架房拒绝已安装沙盒地点与用户场景，重启后仍拒绝；沙盒房可正常移动与安装", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-legacy-"));
  await writeUserScene(dataDir);
  let f = await boot(dataDir);
  try {
    await stageLegacySandboxLoc(f);
    const before = await f.deps.store.snapshot(f.roomId);

    expectStoryMap((await get(f, `${f.path}/map`)).body, [LEGACY_ID, LEGACY_NAME, USER_SCENE.id, USER_SCENE.name, USER_SCENE.desc]);
    await expectRejectedClosed(f, LEGACY_ID, [LEGACY_ID, LEGACY_NAME]);
    await expectRejectedClosed(f, USER_SCENE_ID, [USER_SCENE_ID, USER_SCENE.name, USER_SCENE.desc]);
    expect((await f.deps.store.snapshot(f.roomId)).entities[USER_SCENE_ID]).toBeUndefined();

    const { roomId, actorId } = f;
    const beforeRestart = movementCore(await f.deps.store.snapshot(roomId));
    await f.close();
    f = await boot(dataDir, { roomId, actorId });
    expect(movementCore(await f.deps.store.snapshot(roomId))).toBe(beforeRestart);
    await expectRejectedClosed(f, LEGACY_ID, [LEGACY_ID, LEGACY_NAME]);
    await expectRejectedClosed(f, USER_SCENE_ID, [USER_SCENE_ID, USER_SCENE.name, USER_SCENE.desc]);
    expectStoryMap((await get(f, `${f.path}/map`)).body, [LEGACY_ID, LEGACY_NAME, USER_SCENE.id, USER_SCENE.name, USER_SCENE.desc]);

    // 沙盒对照：原有世界地图场景懒安装与用户场景发布安装保持原样。
    const created = await post(f, "/api/v1/rooms", { mode: "solo" });
    expect(created.statusCode, created.body).toBe(200);
    const sandbox = created.json<{ roomId: string; actorId: string }>();
    const sandboxPath = `/api/v1/rooms/${sandbox.roomId}`;
    const inSandbox = (locId: string) => f.app.inject({
      method: "POST", url: `${sandboxPath}/map/travel`, headers, payload: { actorId: sandbox.actorId, locId },
    });
    const moved = await inSandbox(LEGACY_ID);
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json<{ ok: boolean; scene: { id: string; name: string } }>()).toMatchObject({
      ok: true,
      scene: { id: LEGACY_ID, name: LEGACY_NAME },
    });
    const userMoved = await inSandbox(USER_SCENE_ID);
    expect(userMoved.statusCode, userMoved.body).toBe(200);
    expect(userMoved.json<{ ok: boolean; scene: { id: string; name: string } }>()).toMatchObject({
      ok: true,
      scene: { id: USER_SCENE_ID, name: USER_SCENE.name },
    });
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("旧档越界起点可从相邻剧情地点单向脱困，重启后仍可，且不创建沙盒实体", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-escape-"));
  let f = await boot(dataDir);
  try {
    const started = await travel(f, "loc_teaching_1");
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json<{ ok: boolean }>().ok, started.body).toBe(true);
    await stageLegacySandboxLoc(f);
    await movePlayerTo(f, LEGACY_ID);

    // 越界旧档已在磁盘上；重启后仍应识别并从该遗留起点单向返回剧情地点。
    const { roomId, actorId } = f;
    await f.close();
    f = await boot(dataDir, { roomId, actorId });
    const parked = await f.deps.store.snapshot(roomId);
    expect(parked.room.scene.locId).toBe(LEGACY_ID);
    expect(parked.links.find((l) => l.kind === "located_in" && l.from === actorId)?.to).toBe(LEGACY_ID);
    const entityIds = Object.keys(parked.entities).sort();
    const legacyBefore = parked.entities[LEGACY_ID];

    const moved = await travel(f, "loc_library");
    expect(moved.statusCode, moved.body).toBe(200);
    const payload = moved.json<{
      ok: boolean;
      scene: { id: string; name: string };
      map: { player: { locId: string }; scenes: Array<{ id: string }> };
    }>();
    expect(payload.ok, moved.body).toBe(true);
    expect(payload.scene.id).toBe("loc_library");
    expect(payload.scene.name).toBe("图书馆");
    expect(payload.map.player.locId).toBe("loc_library");
    expect(payload.map.scenes.map((scene) => scene.id).sort()).toEqual([...STORY_IDS].sort());
    expect(moved.body).not.toContain(LEGACY_NAME);
    expect(moved.body).not.toContain(LEGACY_ID);

    const after = await f.deps.store.snapshot(roomId);
    expect(after.room.scene.locId).toBe("loc_library");
    expect(after.links.find((l) => l.kind === "located_in" && l.from === actorId)?.to).toBe("loc_library");
    expect(Object.keys(after.entities).sort()).toEqual(entityIds);
    expect(after.entities[LEGACY_ID]).toEqual(legacyBefore);
    const legacyLinksAfter = after.links
      .filter((l) => l.kind === "located_in" && (l.from === LEGACY_ID || l.to === LEGACY_ID))
      .map((l) => `${l.from}>${l.to}`)
      .sort();
    expect(legacyLinksAfter).toEqual([`loc_teaching_1>${LEGACY_ID}`, `${LEGACY_ID}>loc_teaching_1`]);

    await expectRejectedClosed(f, LEGACY_ID, [LEGACY_ID, LEGACY_NAME]);
    expectStoryMap((await get(f, `${f.path}/map`)).body, [LEGACY_ID, LEGACY_NAME]);
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);

it("多级旧用户场景无直接相邻剧情地点时安全停住，不瞬移、不改档、不进 Turn", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-closed-anchor-chain-"));
  const f = await boot(dataDir);
  try {
    const parentId = "loc_user_legacy_parent";
    const childId = "loc_user_legacy_child";
    const parentName = "旧水房";
    const childName = "旧水房二层";
    await applyOps(f, [
      {
        op: "entity.create",
        args: { id: parentId, kind: "loc", name: parentName, attrs: { coord_x: 1, coord_y: 1 }, tags: [], origin: "ai", canon: false },
        reason: "测试旧用户场景父级",
      },
      {
        op: "entity.create",
        args: { id: childId, kind: "loc", name: childName, attrs: { coord_x: 2, coord_y: 2 }, tags: [], origin: "ai", canon: false },
        reason: "测试旧用户场景子级",
      },
      { op: "link.create", args: { kind: "located_in", from: "loc_library", to: parentId }, reason: "测试旧多级锚点" },
      { op: "link.create", args: { kind: "located_in", from: parentId, to: "loc_library" }, reason: "测试旧多级锚点" },
      { op: "link.create", args: { kind: "located_in", from: parentId, to: childId }, reason: "测试旧多级锚点" },
      { op: "link.create", args: { kind: "located_in", from: childId, to: parentId }, reason: "测试旧多级锚点" },
    ]);
    await applyOps(f, [
      { op: "move.to", args: { actorId: f.actorId, locId: parentId }, reason: "测试旧档越界移动" },
      { op: "move.to", args: { actorId: f.actorId, locId: childId }, reason: "测试旧档越界移动" },
      { op: "scene.set", args: { locId: childId, presentIds: [f.actorId] }, reason: "测试旧档越界镜头" },
    ]);
    const before = await f.deps.store.snapshot(f.roomId);
    const seqBefore = await lastSeq(f.deps.store, f.roomId);

    const res = await travel(f, "loc_library");
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ ok: boolean; code?: string }>();
    expect(body.ok, res.body).toBe(false);
    expect(body.code, res.body).toBe("E_NOT_ADJACENT");
    expect(res.body).not.toContain(parentId);
    expect(res.body).not.toContain(childId);
    expect(res.body).not.toContain(parentName);
    expect(res.body).not.toContain(childName);
    expect(movementCore(await f.deps.store.snapshot(f.roomId))).toBe(movementCore(before));
    expect(await lastSeq(f.deps.store, f.roomId)).toBe(seqBefore);
  } finally {
    await f.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 30_000);
