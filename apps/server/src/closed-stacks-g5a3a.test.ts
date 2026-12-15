/**
 * G5a-3a：t7 老赵、t8 老孙的自动/显式共享判定（真实 createApp/registerRoutes/FileStore）。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, events, get, move, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T12_ACCEPT, T12_REJECT, T3_COMPLETE, chat, installJudge, installModel, lastAutoProgressRecord,
} from "./closed-stacks-g5a2.fixture.ts";
import {
  JIN, LU, T7_OLD_TEXT, T7_TESTIMONY, T8_TESTIMONY, T8_TEXT, reachT7,
} from "./closed-stacks-g5a3a.fixture.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

/** 旧版只认 claims 全量：对旧 context 的 t7 旧问法给拒绝；新 profile 语境给通过。 */
const redAwareJudge = (state: Record<string, unknown>, questions: Record<string, unknown>) => {
  if (Object.prototype.hasOwnProperty.call(questions, "support")) return T3_COMPLETE;
  const legacy = Object.prototype.hasOwnProperty.call(state, "background")
    || Object.prototype.hasOwnProperty.call(state, "knownEvidence")
    || Object.prototype.hasOwnProperty.call(state, "scene");
  return legacy ? T12_REJECT : T12_ACCEPT;
};

describe("G5a-3a t7/t8 红测（先写后修）", () => {
  it("旧版不预知账本日期/卖书人装束的 t7 问法：自动入口应一判推进 t8", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-red-auto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(f, { [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" } });
    const judge = installJudge(f, redAwareJudge);
    await reachT7(f);
    const calls = judge.calls();
    const auto = await chat(f, T7_OLD_TEXT, "g5a3a-red-t7-auto", { target: JIN });
    expect(auto.statusCode, auto.body).toBe(200);
    expect(auto.body).toContain("conversation.committed");
    expect(judge.calls(), "旧版 t7 未接 profile，自动应零判").toBe(calls + 1);
    const state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_old_books");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toContain("ts_jin_books");
  }, 90_000);

  it("旧版不预知账本日期/卖书人装束的 t7 问法：显式核对应通过并推进 t8", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-red-explicit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, redAwareJudge);
    await reachT7(f);
    const accepted = await verify(f, {
      step: "t7", target: JIN, text: T7_OLD_TEXT, clientTurnId: "g5a3a-red-t7-explicit",
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().accepted, "旧版 t7 仍要求 claims 全量，显式应拒绝").toBe(true);
    const state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
  }, 90_000);

  it("t6→t7 自动→t8 自动→t9：真实问法逐字交付、可见提示与判定 wire 不泄答案", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-auto-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel(f, {
      [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" },
      [LU]: { kind: "speak", content: T8_TESTIMONY },
    });
    const judge = installJudge(f);
    await reachT7(f);

    const viewT7 = (await get(f, `${f.path}/story`)).json<{
      step: string;
      investigation: {
        current: { title: string; detail: string; clue: string; target: string };
        evidence: Array<{ id: string }>;
        journal: string[];
      };
    }>();
    expect(viewT7.step).toBe("t7");
    expect(viewT7.investigation.current.title).toBe("问旧书商收书线索");
    expect(viewT7.investigation.current.detail).toContain("旧书市场");
    expect(viewT7.investigation.current.detail).toContain("四库全书总目");
    expect(viewT7.investigation.current.detail).not.toContain("旧西装");
    expect(viewT7.investigation.current.clue).not.toContain("10 月 20 日");
    expect(viewT7.investigation.current.clue).not.toContain("旧西装");
    expect(viewT7.investigation.current.target).toBe(JIN);
    expect(viewT7.investigation.evidence.map((entry) => entry.id)).toContain("ev_donation_gap");
    expect(JSON.stringify(viewT7.investigation.journal)).not.toContain("旧书市场");
    expect(JSON.stringify(viewT7.investigation.journal)).not.toContain("老赵");

    const callsBeforeT7 = judge.calls();
    const t7 = await chat(f, T7_OLD_TEXT, "g5a3a-auto-t7", { target: JIN });
    expect(t7.statusCode, t7.body).toBe(200);
    expect(t7.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(callsBeforeT7 + 1);
    let state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_old_books");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toContain("ts_jin_books");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toBe("");
    const t7Context = judge.states()[callsBeforeT7]!;
    expect(t7Context.target).toBe("老赵");
    expect((t7Context.evidence as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["ev_donation_gap"]);
    expect(t7Context.delivered).toEqual([]);
    expect(t7Context.latest).toBeNull();
    expect(t7Context.earlier).toEqual([]);
    expect(JSON.stringify(t7Context)).not.toContain("旧西装");
    expect(JSON.stringify(t7Context)).not.toContain("10 月 20 日");
    expect(JSON.stringify(t7Context)).not.toContain("之后没再收过");
    const t7Questions = JSON.stringify(judge.questions()[callsBeforeT7]);
    expect(t7Questions).toContain("三者问清任一即可");
    expect(t7Questions).not.toContain("旧西装");
    expect(t7Questions).not.toContain("10 月 20 日");
    const jinPrompt = model.prompts.filter((entry) => entry.actor === JIN).at(-1)!.text;
    expect(jinPrompt).toContain(T7_TESTIMONY);
    expect(jinPrompt).not.toContain("离岗抽烟");
    expect(jinPrompt).not.toContain("从闭架库方向");
    expect(jinPrompt).not.toContain("1985 年捐赠名单是我经手的");
    const autoT7 = lastAutoProgressRecord(await events(f));
    expect(autoT7).toMatchObject({ ok: true, record: { v: 2, st: "c", r: "complete" } });

    await move(f, "loc_playground");
    const viewT8 = (await get(f, `${f.path}/story`)).json<{
      step: string;
      investigation: {
        current: { title: string; detail: string; clue: string; target: string };
        evidence: Array<{ id: string }>;
        journal: string[];
      };
    }>();
    expect(viewT8.step).toBe("t8");
    expect(viewT8.investigation.current.title).toBe("问夜班保安目击");
    expect(viewT8.investigation.current.detail).toContain("监控");
    expect(viewT8.investigation.current.detail).toContain("操场侧门");
    expect(viewT8.investigation.current.detail).not.toContain("书车");
    expect(viewT8.investigation.current.detail).not.toContain("体育场");
    expect(viewT8.investigation.current.detail).not.toContain("推书车");
    expect(viewT8.investigation.current.clue).not.toContain("离岗");
    expect(viewT8.investigation.current.clue).not.toContain("旧西装");
    expect(viewT8.investigation.current.clue).not.toContain("闭架库方向");
    expect(viewT8.investigation.current.clue).not.toContain("书车");
    expect(viewT8.investigation.current.target).toBe(LU);
    expect(viewT8.investigation.evidence.map((entry) => entry.id)).toContain("ev_old_books");
    expect(JSON.stringify(viewT8.investigation.journal)).toContain("旧西装");
    expect(JSON.stringify(viewT8.investigation.journal)).toContain("10 月 20 日");
    expect(JSON.stringify(viewT8.investigation.journal)).toContain("夜班保安在操场侧门");
    expect(JSON.stringify(viewT8.investigation.journal)).not.toContain("体育场侧门");

    const t8 = await chat(f, T8_TEXT, "g5a3a-auto-t8", { target: LU });
    expect(t8.statusCode, t8.body).toBe(200);
    expect(t8.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(callsBeforeT7 + 2);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_guard_sighting");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toContain("ts_lu_cart");
    const t8Context = judge.states()[callsBeforeT7 + 1]!;
    expect(t8Context.target).toBe("老孙");
    expect((t8Context.evidence as Array<{ id: string }>).map((entry) => entry.id)).toEqual(["ev_old_books"]);
    expect(t8Context.delivered).toEqual([]);
    expect(JSON.stringify(t8Context)).not.toContain("推着书车");
    expect(JSON.stringify(t8Context)).not.toContain("从闭架库方向");
    expect(JSON.stringify(t8Context)).not.toContain("离岗抽烟");
    expect(JSON.stringify(t8Context)).not.toContain("18:10 我看见");
    const t8Questions = JSON.stringify(judge.questions()[callsBeforeT7 + 1]);
    expect(t8Questions).toContain("二者问清任一即可");
    expect(t8Questions).not.toContain("穿旧西装");
    expect(t8Questions).not.toContain("从闭架库方向");
    expect(t8Questions).not.toContain("离岗抽烟");
    const luPrompt = model.prompts.filter((entry) => entry.actor === LU).at(-1)!.text;
    expect(luPrompt).toContain(T8_TESTIMONY);
    expect(luPrompt).not.toContain("1985 年捐赠名单是我经手的");
    const autoT8 = lastAutoProgressRecord(await events(f));
    expect(autoT8).toMatchObject({ ok: true, record: { v: 2, st: "c", r: "complete" } });

    const viewT9 = (await get(f, `${f.path}/story`)).json<{
      step: string;
      investigation: { current: { target: string; detail: string }; evidence: Array<{ id: string }> };
    }>();
    expect(viewT9.step).toBe("t9");
    expect(viewT9.investigation.current.target).toBe("npc_closed_zhou");
    expect(viewT9.investigation.current.detail).toContain("馆长");
    expect(viewT9.investigation.evidence.map((entry) => entry.id)).toContain("ev_guard_sighting");
  }, 120_000);

  it("t7/t8 旧 schema 字段只留非判定占位，可见引导不泄未来事实", () => {
    const t7 = closedTasks.find((task) => task.id === "t7")!;
    const t8 = closedTasks.find((task) => task.id === "t8")!;
    for (const task of [t7, t8]) {
      const legacy = JSON.stringify({ gateGroups: task.gateGroups, verify: task.verify });
      expect(legacy).toContain("非判定占位");
      expect(legacy).toContain("生产判定以步骤 profile");
      expect(legacy).not.toContain("10 月 20");
      expect(legacy).not.toContain("旧西装");
      expect(legacy).not.toContain("推车");
      expect(legacy).not.toContain("书车");
      expect(legacy).not.toContain("遗漏任一");
    }
    expect(t7.failHint).not.toContain("旧书商只报");
    expect(t8.failHint).not.toContain("保安说");
    expect(t8.reason).not.toContain("巡逻");
    expect(t8.detail).toContain("操场侧门");
    expect(t8.detail).not.toContain("体育场");
    expect(t8.title).not.toContain("书车");
  });

  it("自动 t7→重启同 ID 零增量/改文 409→显式 t8 重放与改文冲突", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-restart-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(f, { [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" } });
    installJudge(f);
    await reachT7(f);
    const t7 = await chat(f, T7_OLD_TEXT, "g5a3a-restart-t7", { target: JIN });
    expect(t7.statusCode, t7.body).toBe(200);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t8");
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventsBefore = (await events(f)).length;
    await f.close();
    f = undefined;

    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const model = installModel(f, {});
    const judge = installJudge(f);
    const replay = await chat(f, T7_OLD_TEXT, "g5a3a-restart-t7", { target: JIN });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(0);
    expect(model.prompts).toHaveLength(0);
    expect((await events(f)).length).toBe(eventsBefore);
    expect((await snapshot(f!)).entities[actorId]!.attrs.story_step).toBe("t8");

    const changed = await chat(f, `${T7_OLD_TEXT}再说一遍`, "g5a3a-restart-t7", { target: JIN });
    expect(changed.statusCode, changed.body).toBe(409);
    expect(judge.calls()).toBe(0);
    expect((await events(f)).length).toBe(eventsBefore);

    await move(f, "loc_playground");
    const t8 = await verify(f, {
      step: "t8", target: LU, text: "监控为什么缺了 18:00 到 18:10？", clientTurnId: "g5a3a-explicit-t8",
    });
    expect(t8.statusCode, t8.body).toBe(200);
    expect(t8.json().accepted, t8.body).toBe(true);
    expect(judge.calls()).toBe(1);
    const stateAfterT8 = await snapshot(f!);
    expect(stateAfterT8.entities[actorId]!.attrs.story_step).toBe("t9");
    expect(String(stateAfterT8.entities[actorId]!.attrs.story_evidence ?? "")).toContain("ev_guard_sighting");
    expect(String(stateAfterT8.entities[LU]!.attrs.story_testimony ?? "")).toContain("ts_lu_cart");
    const eventsAfterT8 = (await events(f)).length;
    const callsAfterT8 = judge.calls();
    const replayT8 = await verify(f, {
      step: "t8", target: LU, text: "监控为什么缺了 18:00 到 18:10？", clientTurnId: "g5a3a-explicit-t8",
    });
    expect(replayT8.statusCode, replayT8.body).toBe(200);
    expect(replayT8.json().replay, replayT8.body).toBe(true);
    expect(replayT8.json().accepted, replayT8.body).toBe(true);
    expect(judge.calls()).toBe(callsAfterT8);
    expect((await events(f)).length).toBe(eventsAfterT8);
    const changedT8 = await verify(f, {
      step: "t8", target: LU, text: "监控为什么缺了？", clientTurnId: "g5a3a-explicit-t8",
    });
    expect(changedT8.statusCode, changedT8.body).toBe(409);
    expect(judge.calls()).toBe(callsAfterT8);
    expect((await events(f)).length).toBe(eventsAfterT8);
  }, 120_000);
});
