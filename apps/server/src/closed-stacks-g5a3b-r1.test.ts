/**
 * G5a-3b R1：陆廷 t9 未授权系统投影、点 partial 重启补点、追问与收件隔离。
 * 全部系统块断言来自真实 createApp/registerRoutes/FileStore HTTP 链路中的模型端口消息。
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boot, closeAndRemove, get, move, snapshot, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T12_ACCEPT, T3_COMPLETE, YAN, expectOk, installJudge, installModel,
} from "./closed-stacks-g5a2.fixture.ts";
import { reachT8Explicit } from "./closed-stacks-g5a3a.fixture.ts";
import { legacyClosedSeedContent } from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  MA, T9_COMPLETE, T9_PARTIAL_A, T9_PARTIAL_B, T9_POINTS_ATTR, T9_TESTIMONY,
  T9_TEXT_A, T9_TEXT_B, T9_UNCHANGED, ZHOU, chat9, reachT9,
} from "./closed-stacks-g5a3b.fixture.ts";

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

const SYSTEM = (entry: { messages: Array<{ role: string; content: string }> }) =>
  entry.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
const USER = (entry: { messages: Array<{ role: string; content: string }> }) =>
  entry.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
const PRIVATE_FRAGMENTS = [
  "17:55", "18:15", "饭店", "服务员", "找周文英", "谈名册",
  "车才到后门", "我只是去找她", "1985 年捐赠名单是我经手的", "登记簿上签了字",
  "约了人谈", "1985 年的名册",
];
const PUBLIC_RECORD = "保卫处记录显示，馆长 18:20 到过图书馆后门。";
const STRICT_PERMIT = "【剧情·本轮许可（脚本真源）】";

function expectNoPrivateFragments(text: string, label: string) {
  for (const fragment of PRIVATE_FRAGMENTS) expect(text, `${label} 泄露 ${fragment}`).not.toContain(fragment);
  expect(text, `${label} 出现严格许可段`).not.toContain(STRICT_PERMIT);
}

describe("G5a-3b R1 未授权系统投影", () => {
  it("t9 玩家可见提示与真相/待问方向一致", () => {
    const t9 = closedTasks.find((task) => task.id === "t9")!;
    expect(t9.detail).toContain("馆长 18:20 到过图书馆后门");
    expect(t9.detail).toContain("两方面都要问清，可分轮完成");
    expect(t9.detail).not.toContain("有人到过");
    expect(t9.reason).toContain("馆长 18:20 到过图书馆后门");
    expect(t9.clue).toContain("馆长 18:20 到过后门");
    expect(t9.failHint).toContain("两方面都需问清");
    expect(t9.failHint).toContain("可分轮");
    expect(t9.failHint).not.toContain("任一方向即可");
  });

  it("普通 t8、引导 t9、点 partial 与旁听/换目标的系统块不泄未授权片段，玩家原话保留", async () => {
    const seed = legacyClosedSeedContent(ZHOU) ?? "";
    for (const fragment of PRIVATE_FRAGMENTS) expect(seed, `旧 seed 泄露 ${fragment}`).not.toContain(fragment);
    // 普通态：t8 对陆廷说话，他既不是当前目标也未正式授权。
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-r1-normal-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_UNCHANGED));
    await reachT8Explicit(f);
    await move(f, "loc_teaching_1");
    const normalModel = installModel(f, { [ZHOU]: { kind: "speak", content: "你问哪件事？", target: "林晓" } });
    const normal = await chat9(f, "陆馆长，今晚的事你知道什么？", "r1-normal");
    expect(normal.statusCode, normal.body).toBe(200);
    const normalEntry = normalModel.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expectNoPrivateFragments(SYSTEM(normalEntry), "普通态陆廷系统块");
    expect(SYSTEM(normalEntry)).not.toContain("保卫处记录显示");

    // 引导态与点 partial：t9 未许可状态；玩家原话中的时间/饭店不删，但系统块不得给事实。
    await closeAndRemove(f, dataDir);
    f = undefined;
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-r1-guidance-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    let answer: unknown = T9_UNCHANGED;
    const judge = installJudge(f, judgeSwitch(() => answer));
    await reachT9(f);
    const storyView = (await get(f, `${f.path}/story`)).json() as {
      investigation: { current: { detail: string; clue: string } };
    };
    expect(storyView.investigation.current.detail).toContain("馆长 18:20 到过图书馆后门");
    expect(storyView.investigation.current.detail).toContain("两方面都要问清");
    expect(storyView.investigation.current.clue).toContain("馆长 18:20 到过后门");
    const model = installModel(f, {
      [ZHOU]: { kind: "speak", content: "你想问哪一件？", target: "林晓" },
      [YAN]: { kind: "speak", content: "我只听到一些传闻。", target: "林晓" },
    });
    // 本人旁听：玩家先直接问同场景顾青，陆廷此时只是旁听者。
    const bystander = await chat9(f, "顾老师，你怎么看馆长今晚的事？", "r1-bystander", { target: YAN });
    expect(bystander.statusCode, bystander.body).toBe(200);
    const zhouBystander = model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expect(SYSTEM(zhouBystander)).toContain("你只是旁听时");
    expectNoPrivateFragments(SYSTEM(zhouBystander), "旁听陆廷系统块");
    for (const entry of model.prompts.filter((item) => item.actor !== ZHOU)) {
      expectNoPrivateFragments(SYSTEM(entry), `旁听 ${entry.actor} 系统块`);
    }
    const playerLine = "我听说你 17:55 在饭店，服务员能证明？";
    const guidance = await chat9(f, playerLine, "r1-guidance");
    expect(guidance.statusCode, guidance.body).toBe(200);
    const guidanceEntry = model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expectNoPrivateFragments(SYSTEM(guidanceEntry), "引导态陆廷系统块");
    expect(SYSTEM(guidanceEntry)).toContain(PUBLIC_RECORD);
    expect(SYSTEM(guidanceEntry)).toContain("走廊尽头偶尔有学生抱着书经过。");
    expect(SYSTEM(guidanceEntry)).not.toContain("你约了人谈");
    expect(SYSTEM(guidanceEntry)).toContain("1985 年古籍捐赠仪式由你经手。");
    expect(SYSTEM(guidanceEntry)).not.toContain("1985 年捐赠名单是我经手的");
    expect(USER(guidanceEntry)).toContain(playerLine);

    answer = T9_PARTIAL_A;
    const partial = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "r1-point-a" });
    expect(partial.statusCode, partial.body).toBe(200);
    expect(partial.json()).toMatchObject({ ok: true, accepted: false, result: "partial" });
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    expect(String((await snapshot(f)).entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");
    expect(partial.body).not.toContain(T9_TESTIMONY);

    answer = T9_UNCHANGED;
    const partialChat = await chat9(f, "我还想再确认一点。", "r1-after-point-a");
    expect(partialChat.statusCode, partialChat.body).toBe(200);
    expect(partialChat.body).not.toContain(T9_TESTIMONY);
    const partialEntry = model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expectNoPrivateFragments(SYSTEM(partialEntry), "点 partial 陆廷系统块");
    expect(SYSTEM(partialEntry)).toContain(PUBLIC_RECORD);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");

    // 换目标：离开陆廷所在场景去问陈默，陈默系统块不带陆廷私有事实与证词。
    await move(f, "loc_canteen");
    const otherModelStart = model.prompts.length;
    const otherTarget = await chat9(f, "陈默，你知道馆长今晚去了哪吗？", "r1-other-target", { target: MA });
    expect(otherTarget.statusCode, otherTarget.body).toBe(200);
    for (const entry of model.prompts.slice(otherModelStart)) {
      expectNoPrivateFragments(SYSTEM(entry), `换目标 ${entry.actor} 系统块`);
      expect(SYSTEM(entry)).not.toContain(T9_TESTIMONY);
    }
    expect(judge.calls()).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it("自动 A partial 后重启再补 B：已记方向保留、无重判、合齐逐字交付、追问与收件隔离", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-r1-auto-a-partial-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_PARTIAL_A));
    await reachT9(f);
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: "你想先问哪件事？", target: "林晓" } });
    const judge1 = installJudge(f, judgeSwitch(() => T9_PARTIAL_A));
    const first = await chat9(f, T9_TEXT_A, "r1-auto-a");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("conversation.committed");
    expect(judge1.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(String((await snapshot(f)).entities[ZHOU]!.attrs.story_testimony ?? "")).toBe("");
    expect(first.body).not.toContain(T9_TESTIMONY);
    const firstEntry = model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expectNoPrivateFragments(SYSTEM(firstEntry), "自动 A partial 陆廷系统块");

    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.close();
    f = undefined;
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const model2 = installModel(f, { [ZHOU]: { kind: "speak", content: T9_TESTIMONY, target: "林晓" } });
    const judge2 = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    // 重启后同 ID 重放：不重判、不重写、不重问。
    const replay = await chat9(f, T9_TEXT_A, "r1-auto-a");
    expect(replay.statusCode, replay.body).toBe(200);
    expect(judge2.calls()).toBe(0);
    expect(model2.prompts).toHaveLength(0);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("A");

    // 只补 B（不重问 A）：之前 A 的进度仍在，B 成功后合齐并逐字交付。
    const second = await chat9(f, T9_TEXT_B, "r1-auto-b");
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toContain("conversation.committed");
    expect(second.body).toContain(T9_TESTIMONY);
    expect(judge2.calls()).toBe(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toContain("ts_zhou_timeline");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_director_timeline");
    const completedEntry = model2.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expect(SYSTEM(completedEntry)).toContain(T9_TESTIMONY);
    expect(SYSTEM(completedEntry)).toContain(STRICT_PERMIT);
    const yanBystander = model2.prompts.filter((entry) => entry.actor === YAN).at(-1);
    if (yanBystander) {
      expect(SYSTEM(yanBystander)).not.toContain(T9_TESTIMONY);
      expect(SYSTEM(yanBystander)).not.toContain(STRICT_PERMIT);
    }

    // 已合法交付后的追问：本人保留权威证词；系统块不再给严格许可，玩家原话仍保留；旁听者隔离。
    model2.rules[ZHOU] = { kind: "speak", content: "按已正式说明的内容回答。", target: "林晓" };
    const followupLine = "你 17:55 在哪里？饭店服务员能证明吗？";
    const followup = await chat9(f, followupLine, "r1-followup");
    expect(followup.statusCode, followup.body).toBe(200);
    const followupEntry = model2.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!;
    expect(SYSTEM(followupEntry)).toContain(T9_TESTIMONY);
    expect(SYSTEM(followupEntry)).toContain("已交付后追问");
    expect(SYSTEM(followupEntry)).not.toContain(STRICT_PERMIT);
    expect(SYSTEM(followupEntry)).not.toContain("先推给学校处理");
    expect(USER(followupEntry)).toContain(followupLine);
    for (const entry of model2.prompts.filter((item) => item.actor !== ZHOU)) {
      expect(SYSTEM(entry)).not.toContain(T9_TESTIMONY);
      expectNoPrivateFragments(SYSTEM(entry), `已交付旁听 ${entry.actor} 系统块`);
    }
  }, 120_000);

  it("自动 B partial 后重启再补 A：显式收口共享同一点数并正常交付", async () => {
    dataDir = await mkdtemp(join(tmpdir(), "g5a3b-r1-auto-b-partial-"));
    f = await boot(dataDir, undefined, { g4C2b: true });
    installJudge(f, judgeSwitch(() => T9_PARTIAL_B));
    await reachT9(f);
    const model = installModel(f, { [ZHOU]: { kind: "speak", content: "你想先问哪件事？", target: "林晓" } });
    const judge1 = installJudge(f, judgeSwitch(() => T9_PARTIAL_B));
    const first = await chat9(f, T9_TEXT_B, "r1-auto-b-partial");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.body).toContain("conversation.committed");
    expect(judge1.calls()).toBe(1);
    expect((await snapshot(f)).entities[f.actorId]!.attrs[T9_POINTS_ATTR]).toBe("B");
    expect((await snapshot(f)).entities[f.actorId]!.attrs.story_step).toBe("t9");
    expect(first.body).not.toContain(T9_TESTIMONY);
    expectNoPrivateFragments(SYSTEM(model.prompts.filter((entry) => entry.actor === ZHOU).at(-1)!), "自动 B partial 陆廷系统块");

    const roomId = f.roomId;
    const actorId = f.actorId;
    await f.close();
    f = undefined;
    f = await boot(dataDir, { roomId, actorId }, { g4C2b: true });
    const judge2 = installJudge(f, judgeSwitch(() => T9_COMPLETE));
    const done = await verify(f, { step: "t9", target: ZHOU, text: T9_TEXT_A, clientTurnId: "r1-explicit-a" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ ok: true, accepted: true, result: "complete" });
    expect(judge2.calls()).toBe(1);
    const state = await snapshot(f);
    expect(state.entities[f.actorId]!.attrs.story_step).toBe("t10");
    expect(String(state.entities[f.actorId]!.attrs[T9_POINTS_ATTR] ?? "")).toBe("");
    expect(String(state.entities[ZHOU]!.attrs.story_testimony ?? "")).toContain("ts_zhou_timeline");
    expect(String(state.entities[f.actorId]!.attrs.story_evidence ?? "")).toContain("ev_director_timeline");
    expect(done.body).toContain(T9_TESTIMONY);
  }, 120_000);
});
