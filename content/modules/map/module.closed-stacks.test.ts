/**
 * 《闭架》地图模块的实际移动权限（#184/#188 后续）：
 * - 已在房间里的旧沙盒地点不是合法目的地：intent/tool 都必须拒绝，不产 Proposal；
 * - 旧沙盒场景即使提供更短路径，也不能被 BFS 当作合法多跳的中转；
 * - 视图只列剧本地点，不因旧实体存活而回显沙盒地点。
 */
import { describe, expect, it } from "vitest";
import { OP_NAMES, type AttrDef, type Entity, type Link, type WorldState } from "@galgame/shared";
import { SELF_ID, makeCtx, makeRegistry, makeRoom } from "@galgame/testkit";
import { closedStacks } from "../../story/closed-stacks/closed-stacks-data.ts";
import mod from "./module";

const registry = makeRegistry([
  { key: "coord_x", type: "number", scope: ["loc", "npc", "plr"], min: 0, max: 3000, default: 0, visibility: "public", display: { label: "X", hidden: true } },
  { key: "coord_y", type: "number", scope: ["loc", "npc", "plr"], min: 0, max: 3000, default: 0, visibility: "public", display: { label: "Y", hidden: true } },
] satisfies AttrDef[]);

const SHORTCUT_ID = "loc_secret_shortcut";
const SHORTCUT_NAME = "沙盒捷径";

function entity(id: string, kind: Entity["kind"], name: string, attrs: Entity["attrs"] = {}): Entity {
  return { id, kind, name, attrs, tags: [], origin: "seed", canon: false, status: "active", createdAt: 0, updatedAt: 0 };
}

let linkSeq = 0;
function located(from: string, to: string): Link {
  return { id: `link_closed_${++linkSeq}`, kind: "located_in", from, to, createdAt: 0 };
}

/** 真实剧本地点图 + 两个"旧存档遗留"的沙盒地点（其中一个提供 2 跳捷径）。 */
function closedState(): WorldState {
  const state = makeRoom();
  state.entities = {};
  state.links = [];
  state.room.members = [{ actorId: SELF_ID, role: "player", joinedSeq: 0 }];
  state.room.scene = { locId: "loc_health", presentIds: [SELF_ID] };
  state.entities[SELF_ID] = entity(SELF_ID, "plr", "我", {
    coord_x: 0,
    coord_y: 0,
    [closedStacks.keys.arc]: closedStacks.scenarioId,
    [closedStacks.keys.step]: "step_1",
  });
  closedStacks.setting.locs.forEach((loc, index) => {
    state.entities[loc.id] = entity(loc.id, "loc", loc.name, {
      coord_x: 100 + index * 10,
      coord_y: 100 + index * 10,
    });
  });
  const seen = new Set<string>();
  for (const loc of closedStacks.setting.locs) {
    for (const to of loc.exits) {
      const key = [loc.id, to].sort().join("|");
      if (seen.has(key)) continue;
      seen.add(key);
      state.links.push(located(loc.id, to));
    }
  }
  // 旧沙盒地点：教学 A 楼锚在教学楼；捷径同时连接校医院与信息馆（会让健康→信息馆变 2 跳）。
  state.entities[SHORTCUT_ID] = entity(SHORTCUT_ID, "loc", SHORTCUT_NAME, { coord_x: 900, coord_y: 900 });
  state.links.push(located("loc_health", SHORTCUT_ID), located(SHORTCUT_ID, "loc_info_hall"));
  return state;
}

function ctxOf(state: WorldState, input = "") {
  return makeCtx({ state, registry, input });
}

function moveLocs(proposals: Array<{ op: string; args: Record<string, unknown> }>): string[] {
  return proposals.filter((p) => p.op === "move.to").map((p) => String(p.args.locId));
}

describe("map 模块 · 《闭架》实际移动权限", () => {
  it("tool/intent 都拒绝旧沙盒目的地，不产 Proposal，也不回显沙盒名称", async () => {
    const state = closedState();
    const before = JSON.stringify(state);
    const tool = await mod.tool!("map.travel", { locId: SHORTCUT_ID }, ctxOf(state));
    expect(tool).toMatchObject({ ok: false, proposals: [] });
    expect(tool.error?.code).toBe("E_REF_NOT_FOUND");
    expect(tool.error?.message ?? "").not.toContain(SHORTCUT_NAME);
    expect(tool.error?.message ?? "").not.toContain(SHORTCUT_ID);
    const intent = await mod.intent!(ctxOf(state, `去${SHORTCUT_NAME}`));
    expect(intent).toMatchObject({ ok: false, proposals: [] });
    expect(intent.error?.code).toBe("E_REF_NOT_FOUND");
    expect(intent.error?.message ?? "").not.toContain(SHORTCUT_NAME);
    expect(JSON.stringify(state)).toBe(before);
  });

  it("合法多跳不借道旧沙盒捷径", async () => {
    const out = await mod.tool!("map.travel", { locId: "loc_info_hall" }, ctxOf(closedState()));
    expect(out.ok).toBe(true);
    for (const p of out.proposals) expect(OP_NAMES).toContain(p.op);
    expect(moveLocs(out.proposals)).toEqual(["loc_canteen", "loc_library", "loc_info_hall"]);
    expect(moveLocs(out.proposals)).not.toContain(SHORTCUT_ID);
  });

  it("遗留越界起点可单向回到相邻剧情地点，之后只在剧情地点内走", async () => {
    const state = closedState();
    state.room.scene = { locId: SHORTCUT_ID, presentIds: [SELF_ID] };
    const direct = await mod.tool!("map.travel", { locId: "loc_info_hall" }, ctxOf(state));
    expect(direct.ok).toBe(true);
    for (const p of direct.proposals) expect(OP_NAMES).toContain(p.op);
    expect(moveLocs(direct.proposals)).toEqual(["loc_info_hall"]);
    expect(JSON.stringify(direct)).not.toContain(SHORTCUT_ID);
    expect(JSON.stringify(direct)).not.toContain(SHORTCUT_NAME);

    const multi = await mod.tool!("map.travel", { locId: "loc_library" }, ctxOf(state));
    expect(multi.ok).toBe(true);
    expect(moveLocs(multi.proposals)).toEqual(["loc_info_hall", "loc_library"]);
    expect(JSON.stringify(multi)).not.toContain(SHORTCUT_ID);
    expect(JSON.stringify(multi)).not.toContain(SHORTCUT_NAME);
  });

  it("多级旧用户场景无直接相邻剧情地点时安全停住，不借道旧地点", async () => {
    const state = closedState();
    const parent = "loc_user_legacy_parent";
    const child = "loc_user_legacy_child";
    state.entities[parent] = entity(parent, "loc", "旧水房", { coord_x: 1, coord_y: 1 });
    state.entities[child] = entity(child, "loc", "旧水房二层", { coord_x: 2, coord_y: 2 });
    state.links.push(
      located("loc_library", parent), located(parent, "loc_library"),
      located(parent, child), located(child, parent),
    );
    state.room.scene = { locId: child, presentIds: [SELF_ID] };
    const out = await mod.tool!("map.travel", { locId: "loc_library" }, ctxOf(state));
    expect(out.ok).toBe(true);
    expect(out.proposals).toEqual([]);
    expect(JSON.stringify(out)).not.toContain(parent);
    expect(JSON.stringify(out)).not.toContain(child);
    expect(JSON.stringify(out)).not.toContain("旧水房");
  });

  it("视图只列剧本地点，不回显遗留的沙盒地点", async () => {
    const state = closedState();
    const before = JSON.stringify(state);
    const view = mod.view!(ctxOf(state));
    const mapItems = view?.lists?.find((list) => list.id === "map")?.items ?? [];
    expect(mapItems.map((item) => item.key).sort()).toEqual(closedStacks.setting.locs.map((loc) => loc.id).sort());
    expect(JSON.stringify(view)).not.toContain(SHORTCUT_ID);
    expect(JSON.stringify(view)).not.toContain(SHORTCUT_NAME);
    expect(JSON.stringify(state)).toBe(before);
  });
});
