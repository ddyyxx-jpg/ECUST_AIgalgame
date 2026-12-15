/**
 * G5a-3b t9：自动/显式混用、最终 append 失败重放、并发与快照重启。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, events, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T12_ACCEPT, T3_COMPLETE, installJudge, installModel,
} from "./closed-stacks-g5a2.fixture.ts";
import {
  T9_COMPLETE, T9_PARTIAL_A, T9_PARTIAL_B, T9_POINTS_ATTR, T9_TESTIMONY,
  T9_TEXT_A, T9_TEXT_B, ZHOU, chat9, reachT9,
} from "./closed-stacks-g5a3b.fixture.ts";
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";

let dataDir = "";
let f: Fx | undefined;

afterEach(async () => {
  if (f) await closeAndRemove(f, dataDir);
  f = undefined;
});

function judgeSwitch(nextT9: () => unknown) {
  return (_state: Record<string, unknown>, questions: Record<string, unknown>) => {
    const keys = Object.keys(questions).sort().join(",");
    if (keys === "A,B,X") return nextT9();
    if (keys === "A,B,X,support") return T3_COMPLETE;
    if (Object.prototype.hasOwnProperty.call(questions, "verdict")) return T12_ACCEPT;
    return T3_COMPLETE;
  };
}

function progressCount(list: readonly Envelope[]) {
  return list.filter((event) => event.type === "attr.changed"
    && (event.payload as { key?: string }).key === "story_t3_auto_attempt"
    && String((event.payload as { to?: unknown }).to ?? "").includes("\"v\":2")).length;
}

describe("G5a-3b t9 混用、失败恢复与重启", () => {
  it("显式 A partial→自动 B complete；自动 A partial→显式 B complete，两个方向均共享同一点数", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-mix-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_PARTIAL_A;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const calls0 = judge.calls();
    const explicitA = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "mix-explicit-a" });
    expect(explicitA.json()).toMatchObject({ ok: true, result: "partial" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    answer = T9_PARTIAL_B;
    const autoB = await chat9(f, T9_TEXT_B, "mix-auto-b");
    expect(autoB.statusCode, autoB.body).toBe(200);
    expect(autoB.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(calls0 + 2);
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t10");
    const replayA = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "mix-explicit-a" });
    expect(replayA.statusCode, replayA.body).toBe(200);
    expect(replayA.json()).toMatchObject({ ok: true, accepted: false, result: "partial", replay: true });
    expect(judge.calls()).toBe(calls0 + 2);
    expect(model.prompts.length).toBeGreaterThan(0);

    // 第二间房：自动 A partial→显式 B complete；自动请求重放零新增。
    await closeAndRemove(f, dataDir);
    f = undefined;
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-mix-reverse-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    answer = T9_PARTIAL_A;
    const judge2 = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    installModel(f, { [ZHOU]: { kind: "speak", content: "你想问哪一件？", target: "林晓" } });
    const calls1 = judge2.calls();
    const autoA = await chat9(f, T9_TEXT_A, "mix-auto-a");
    expect(autoA.statusCode, autoA.body).toBe(200);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    answer = T9_PARTIAL_B;
    const explicitB = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_B, clientTurnId: "mix-explicit-b" });
    expect(explicitB.statusCode, explicitB.body).toBe(200);
    expect(explicitB.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
    expect(judge2.calls()).toBe(calls1 + 2);
    const eventsLen = (await events(f)).length;
    const replayAuto = await chat9(f, T9_TEXT_A, "mix-auto-a");
    expect(replayAuto.statusCode, replayAuto.body).toBe(200);
    expect(judge2.calls()).toBe(calls1 + 2);
    expect((await events(f)).length).toBe(eventsLen);
  }, 120_000);

  it("自动 t9 最终 append 失败后同 ID 完成原批：零新 Jev、零新模型、无幽灵台词/重复推进；重启同 ID 零写", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-append-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_COMPLETE));
    await reachT9(f);
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const judge = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const store = f.deps.store as unknown as { append: (roomId: string, envs: Envelope[]) => Promise<void> };
    const originalAppend = store.append.bind(store);
    let failed = false;
    store.append = async (roomId: string, envs: Envelope[]) => {
      if (!failed && envs.some((event) => event.causedBy === "evt_conv_g5a3b-append")) {
        failed = true;
        throw new Error("injected final append failure");
      }
      return originalAppend(roomId, envs);
    };
    const first = await chat9(f, T9_TEXT_A, "g5a3b-append");
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain("E_STORE_FAULT");
    expect(judge.calls()).toBe(1);
    let state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");
    const modelCalls = f.llmCalls.length;
    const retry = await chat9(f, T9_TEXT_A, "g5a3b-append");
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    expect(f.llmCalls.length).toBe(modelCalls);
    expect(model.prompts.length).toBeGreaterThan(0);
    state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    const batch = (await events(f)).filter((event) => event.causedBy === "evt_conv_g5a3b-append");
    expect(progressCount(batch)).toBe(1);
    expect(batch.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { to?: unknown }).to === "t10")).toHaveLength(1);
    expect(batch.filter((event) => event.type === "memory.written"
      && (event.payload as { ownerId?: string; tags?: string[] }).ownerId === ZHOU
      && Array.isArray((event.payload as { tags?: string[] }).tags)
      && (event.payload as { tags: string[] }).tags.includes("dialogue"))).toHaveLength(1);

  }, 120_000);

  it("正常完成 t9 后带真实会话快照重启：同 ID 重放零判定/零模型/零写入", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-restart-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_COMPLETE));
    await reachT9(f);
    installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const judge = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const done = await chat9(f, T9_TEXT_A, "g5a3b-restart");
    expect(done.statusCode, done.body).toBe(200);
    expect(done.body).toContain("conversation.committed");
    expect(judge.calls()).toBe(1);
    const roomId = f.roomId;
    const actorId = f.actorId;
    const eventsBefore = (await events(f)).length;
    await f.close();
    f = undefined;
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const model2 = installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const judge2 = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const replay = await chat9(f, T9_TEXT_A, "g5a3b-restart");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.body).toContain("conversation.committed");
    expect(judge2.calls()).toBe(0);
    expect(model2.prompts).toHaveLength(0);
    expect((await events(f)).length).toBe(eventsBefore);
    expect((await snapshot(f)).entities[actorId]!.attrs.story_step).toBe("t10");
  }, 90_000);

  it("并发两个新 ID 只判一次、只推进一次", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-concurrent-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_COMPLETE));
    await reachT9(f);
    installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const judge = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const [a, b] = await Promise.all([
      chat9(f, T9_TEXT_A, "g5a3b-concurrent-a"),
      chat9(f, T9_TEXT_B, "g5a3b-concurrent-b"),
    ]);
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    expect(judge.calls()).toBe(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    const all = await events(f);
    expect(progressCount(all)).toBe(1);
    expect(all.filter((event) => event.type === "attr.changed"
      && (event.payload as { key?: string }).key === "story_step"
      && (event.payload as { to?: unknown }).to === "t10")).toHaveLength(1);
  }, 90_000);
});
