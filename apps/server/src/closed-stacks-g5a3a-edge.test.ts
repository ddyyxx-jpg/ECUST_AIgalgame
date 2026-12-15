/**
 * G5a-3a 边界：t7/t8 缺前置/入口门禁/旁听干扰、审核/坏包/改写/落盘失败、双入口/并发/重启。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sessionSnapshotPath } from "../../../packages/engine/src/v2/conversation-snapshot.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import {
  boot, closeAndRemove, events, get, move, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  BAD_T12_PACKS, MA, T12_ACCEPT, autoEventsOf, chat, installJudge, installModel,
  lastAutoProgressRecord, lastAutoRecord,
} from "./closed-stacks-g5a2.fixture.ts";
import {
  JIN, LU, T7_OLD_TEXT, T7_TESTIMONY, T8_TESTIMONY, T8_TEXT, aliasChat, reachT7, reachT8Explicit,
} from "./closed-stacks-g5a3a.fixture.ts";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

async function setStep(step: string): Promise<void> {
  const seq = (await events(f!)).length + 1;
  const applied = await f!.deps.arbiter.apply(f!.roomId, [{
    op: "attr.set", args: { entityId: f!.actorId, key: "story_step", value: step },
    by: "test", reason: "G5a-3a 缺前置夹具",
  }], {
    v: 1, id: `evt_g5a3a_step_${f!.roomId}_${seq}`, roomId: f!.roomId, seq,
    ts: Date.now(), actorId: "system", type: "room.bootstrap", payload: {},
  } as Envelope);
  expect(applied.ok, JSON.stringify(applied)).toBe(true);
}

describe("G5a-3a 边界与审核", () => {
  it("t7/t8 缺在场/地点前置：自动零判定、显式 409；入口之外的私语/广播/错对象零自动判且旧旁听不污染", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-missing-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    await setStep("t7");
    const model = installModel(f, {
      [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" },
      [LU]: { kind: "speak", content: T8_TESTIMONY },
    });
    const judge = installJudge(f);
    const autoBefore = autoEventsOf(await events(f)).length;
    const missingAuto = await chat(f, T7_OLD_TEXT, "g5a3a-missing-auto", { target: JIN });
    expect(missingAuto.statusCode, missingAuto.body).toBe(200);
    expect(judge.calls()).toBe(0);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");
    expect(autoEventsOf(await events(f)).length).toBe(autoBefore);
    const missingPrompt = model.prompts.filter((entry) => entry.actor === JIN).at(-1);
    if (missingPrompt) expect(missingPrompt.text).not.toContain("ts_jin_books");
    const eventsAfterAuto = (await events(f)).length;
    const missingExplicit = await verify(f, {
      step: "t7", target: JIN, text: T7_OLD_TEXT, clientTurnId: "g5a3a-missing-explicit",
    });
    expect(missingExplicit.statusCode, missingExplicit.body).toBe(409);
    expect(judge.calls()).toBe(0);
    expect((await events(f)).length).toBe(eventsAfterAuto);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");

    await setStep("t8");
    const judgeT8 = installJudge(f);
    const missingT8 = await chat(f, T8_TEXT, "g5a3a-missing-t8", { target: LU });
    expect(missingT8.statusCode, missingT8.body).toBe(200);
    expect(judgeT8.calls()).toBe(0);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t8");
    const eventsAfterT8 = (await events(f)).length;
    const missingT8Explicit = await verify(f, {
      step: "t8", target: LU, text: T8_TEXT, clientTurnId: "g5a3a-missing-t8-explicit",
    });
    expect(missingT8Explicit.statusCode, missingT8Explicit.body).toBe(409);
    expect(judgeT8.calls()).toBe(0);
    expect((await events(f)).length).toBe(eventsAfterT8);

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-gates-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model2 = installModel(f, {
      [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" },
      [MA]: { kind: "speak", content: "我什么都没看见。" },
    });
    installJudge(f);
    await reachT7(f);
    const judge2 = installJudge(f);
    const whisper = await chat(f, T7_OLD_TEXT, "g5a3a-whisper", { mode: "whisper", target: JIN });
    const broadcast = await chat(f, T7_OLD_TEXT, "g5a3a-broadcast", { mode: "broadcast", target: null });
    const wrongTarget = await chat(f, "你刚才在侧门看见什么了？", "g5a3a-wrong-target", { target: MA });
    for (const res of [whisper, broadcast, wrongTarget]) {
      expect(res.statusCode, res.body).toBe(200);
    }
    expect(judge2.calls()).toBe(0);
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");
    expect(autoEventsOf(await events(f))).toHaveLength(0);
    expect(model2.prompts.some((entry) => entry.actor === JIN && entry.text.includes(T7_TESTIMONY))).toBe(false);
    const maPromptsBefore = model2.prompts.filter((entry) => entry.actor === MA).length;
    expect(maPromptsBefore).toBeGreaterThan(0);
    const maTestimonyBefore = String((await snapshot(f!)).entities[MA]!.attrs.story_testimony ?? "");

    const t7 = await chat(f, T7_OLD_TEXT, "g5a3a-bystander-t7", { target: JIN });
    expect(t7.statusCode, t7.body).toBe(200);
    expect(t7.body).toContain("conversation.committed");
    expect(judge2.calls()).toBe(1);
    const state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toContain("ts_jin_books");
    expect(String(state.entities[MA]!.attrs.story_testimony ?? "")).toBe(maTestimonyBefore);
    const t7Context = judge2.states()[0]!;
    expect(t7Context.target).toBe("老赵");
    expect(t7Context.latest).toBeNull();
    expect(t7Context.earlier).toEqual([]);
    expect(JSON.stringify(t7Context)).not.toContain("我什么都没看见");
    const jinPrompt = model2.prompts.filter((entry) => entry.actor === JIN).at(-1)!.text;
    expect(jinPrompt).toContain(T7_TESTIMONY);
    const maPrompts = model2.prompts.filter((entry) => entry.actor === MA);
    for (const entry of maPrompts) {
      expect(entry.text).not.toContain("本轮许可（脚本真源）");
      expect(entry.text).not.toContain("逐字模式");
      expect(entry.text).not.toContain("ts_jin_books");
    }
  }, 120_000);

  it("t7 自动：输入/输出审核阻断、改写拒绝、坏包 pending/同 ID 409、新 ID 继续；t8 最终 append 失败后同 ID 重试零新判定", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-audit-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel(f, {
      [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" },
      [LU]: { kind: "speak", content: T8_TESTIMONY },
    });
    installJudge(f);
    await reachT7(f);
    const judge = installJudge(f);

    const audit = (f.deps.conversation!.host as unknown as {
      deps: { audit: { review: (args: { actorId?: string }) => Promise<unknown> } };
    }).deps.audit;
    const originalReview = audit.review;
    try {
      audit.review = async (args) => args.actorId === f!.actorId
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const inputBlocked = await chat(f, T7_OLD_TEXT, "g5a3a-audit-input", { target: JIN });
      expect(inputBlocked.statusCode, inputBlocked.body).toBe(200);
      expect(judge.calls()).toBe(0);
      expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");
    } finally {
      audit.review = originalReview;
    }
    try {
      audit.review = async (args) => args.actorId === JIN
        ? { kind: "blocked", verdict: { allow: false, severity: 10 } } : { kind: "ok" };
      const outputBlocked = await chat(f, T7_OLD_TEXT, "g5a3a-audit-output", { target: JIN });
      expect(outputBlocked.statusCode, outputBlocked.body).toBe(200);
      expect(outputBlocked.body).not.toContain(T7_TESTIMONY);
      expect(judge.calls()).toBe(1);
      expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t7");
      expect(String((await snapshot(f!)).entities[JIN]!.attrs.story_testimony ?? "")).toBe("");
    } finally {
      audit.review = originalReview;
    }

    // 改写：判定接受但台词非逐字，不推进/不落证词许可台词。
    model.rules[JIN] = {
      kind: "speak", content: "赵师傅，你收过馆里的书吗？卖书的人长什么样？", target: "那位学生",
    };
    const rewrite = await chat(f, T7_OLD_TEXT, "g5a3a-rewrite", { target: JIN });
    expect(rewrite.statusCode, rewrite.body).toBe(200);
    expect(rewrite.body).not.toContain("赵师傅，你收过馆里的书吗？卖书的人长什么样？");
    expect(judge.calls()).toBe(2);
    let state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t7");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toBe("");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).not.toContain("ev_old_books");

    // 坏包：技术错误不是语义拒绝，pending 保留；同 ID 409 零重复；新 ID 继续。
    let makeBad = true;
    model.rules[JIN] = { kind: "speak", content: T7_TESTIMONY, target: "那位学生" };
    const packJudge = installJudge(f, () => (makeBad ? BAD_T12_PACKS[0]![1] : T12_ACCEPT));
    const badId = "g5a3a-bad-auto";
    const bad = await chat(f, T7_OLD_TEXT, badId, { target: JIN });
    expect(bad.statusCode, bad.body).toBe(200);
    expect(packJudge.calls()).toBe(1);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t7");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toBe("");
    const all = await events(f);
    const pending = lastAutoRecord(all);
    expect(pending).toMatchObject({ ok: true, record: { v: 1, st: "p" } });
    const eventsAtBad = all.length;
    const again = await chat(f, T7_OLD_TEXT, badId, { target: JIN });
    expect(again.statusCode, again.body).toBe(409);
    expect(packJudge.calls()).toBe(1);
    expect((await events(f)).length).toBe(eventsAtBad);
    makeBad = false;
    const goodId = "g5a3a-good-auto";
    const good = await chat(f, T7_OLD_TEXT, goodId, { target: JIN });
    expect(good.statusCode, good.body).toBe(200);
    expect(good.body).toContain("conversation.committed");
    expect(packJudge.calls()).toBe(2);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_old_books");

    await move(f, "loc_playground");
    const packJudge2 = installJudge(f);
    const store = f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => Promise<void> };
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === "evt_conv_g5a3a-append-t8")) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat(f, T8_TEXT, "g5a3a-append-t8", { target: LU });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(packJudge2.calls()).toBe(1);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toBe("");
    const llm = model.prompts.length;
    const retry = await chat(f, T8_TEXT, "g5a3a-append-t8", { target: LU });
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.body).toContain("conversation.committed");
    expect(packJudge2.calls()).toBe(1);
    expect(model.prompts.length).toBe(llm);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toContain("ts_lu_cart");
    const appendBatch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5a3a-append-t8");
    expect(appendBatch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string }).ownerId === LU
      && Array.isArray((event.payload as { tags?: string[] }).tags)
      && (event.payload as { tags: string[] }).tags.includes("dialogue"))).toHaveLength(1);
  }, 120_000);

  it("t8 自动（显式 t7 后）：alias 入口改写失败/坏包 pending/合法推进；t7 并发两个新 ID 只判一次只推进一次", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-t8-alias-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    const model = installModel(f, { [LU]: { kind: "speak", content: T8_TESTIMONY } });
    installJudge(f);
    await reachT8Explicit(f);
    const judge = installJudge(f);
    model.rules[LU] = { kind: "speak", content: "保安说监控缺了十分钟，但他说没看见什么。" };
    const rewrite = await aliasChat(f, T8_TEXT, "g5a3a-alias-rewrite", LU);
    expect(rewrite.statusCode, rewrite.body).toBe(200);
    expect(rewrite.body).not.toContain("保安说监控缺了十分钟，但他说没看见什么。");
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toBe("");

    let makeBad = true;
    model.rules[LU] = { kind: "speak", content: T8_TESTIMONY };
    const packJudge = installJudge(f, () => (makeBad ? BAD_T12_PACKS[0]![1] : T12_ACCEPT));
    const badId = "g5a3a-alias-bad";
    const bad = await aliasChat(f, T8_TEXT, badId, LU);
    expect(bad.statusCode, bad.body).toBe(200);
    expect(packJudge.calls()).toBe(1);
    const pending = lastAutoRecord(await events(f));
    expect(pending).toMatchObject({ ok: true, record: { v: 1, st: "p" } });
    expect((await snapshot(f!)).entities[f.actorId]!.attrs.story_step).toBe("t8");
    const eventsAtBad = (await events(f)).length;
    const again = await aliasChat(f, T8_TEXT, badId, LU);
    expect(again.statusCode, again.body).toBe(409);
    expect(packJudge.calls()).toBe(1);
    expect((await events(f)).length).toBe(eventsAtBad);
    makeBad = false;
    const good = await aliasChat(f, T8_TEXT, "g5a3a-alias-good", LU);
    expect(good.statusCode, good.body).toBe(200);
    expect(good.body).toContain("conversation.committed");
    expect(packJudge.calls()).toBe(2);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_guard_sighting");
    expect(String(state.entities[LU]!.attrs.story_testimony ?? "")).toContain("ts_lu_cart");
    const progress = lastAutoProgressRecord(await events(f));
    expect(progress).toMatchObject({ ok: true, record: { v: 2, st: "c", r: "complete" } });
    const view = (await get(f, `${f.path}/story`)).json<{ step: string }>();
    expect(view.step).toBe("t9");

    await closeAndRemove(f, dataDir);
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-concurrent-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(f, { [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" } });
    installJudge(f);
    await reachT7(f);
    const judge2 = installJudge(f);
    const eventsBefore = await events(f);
    const [a, b] = await Promise.all([
      chat(f, T7_OLD_TEXT, "g5a3a-concurrent-a", { target: JIN }),
      chat(f, T7_OLD_TEXT, "g5a3a-concurrent-b", { target: JIN }),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(judge2.calls()).toBe(1);
    state = await snapshot(f!);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t8");
    expect(String(state.entities[JIN]!.attrs.story_testimony ?? "")).toContain("ts_jin_books");
    const stepChanges = (await events(f)).slice(eventsBefore.length).filter((event) => event.type === "attr.changed"
      && (event.payload as { entityId?: string }).entityId === f!.actorId
      && (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { to?: string }).to === "t8");
    expect(stepChanges).toHaveLength(1);
  }, 120_000);

  it("坏包 pending 但无会话快照重启：同 ID 409 零新判定，新 ID 可继续", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3a-pending-restart-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installModel(f, { [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" } });
    installJudge(f);
    await reachT7(f);
    const pendingJudge = installJudge(f, () => BAD_T12_PACKS[0]![1]);
    const pendingId = "g5a3a-pending-restart";
    const first = await chat(f, T7_OLD_TEXT, pendingId, { target: JIN });
    expect(first.statusCode, first.body).toBe(200);
    expect(pendingJudge.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.close();
    f = undefined;
    await rm(sessionSnapshotPath(dataDir, roomId), { force: true });
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const afterJudge = installJudge(f);
    installModel(f, { [JIN]: { kind: "speak", content: T7_TESTIMONY, target: "那位学生" } });
    const replay = await chat(f, T7_OLD_TEXT, pendingId, { target: JIN });
    expect(replay.statusCode, replay.body).toBe(409);
    expect(afterJudge.calls()).toBe(0);
    expect((await snapshot(f!)).entities[actorId]!.attrs.story_step).toBe("t7");
    const fresh = await chat(f, T7_OLD_TEXT, `${pendingId}-new`, { target: JIN });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(afterJudge.calls()).toBe(1);
    expect((await snapshot(f!)).entities[actorId]!.attrs.story_step).toBe("t8");
  }, 120_000);
});
