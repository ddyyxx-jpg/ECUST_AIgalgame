/**
 * #177 第一批独立验收：老赵（t7 旧书商）/ 老孙（t8 夜班保安）/ 陆廷（t9 馆长）。
 *
 * 只用真实知识投影（closedStacksKnowledge / …WithPreview）、真实消息装配（buildNpcMessages）
 * 以及真实 HTTP 入口→模型端口替身（fixture 的 sw.chat spy）来断言阶段与信息边界；
 * 不逐字断言模型台词，不伪造证据，不调用真实模型。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConversationPolicy, loadModes } from "../../../packages/engine/src/v2/delivery.ts";
import { buildNpcMessages } from "../../../packages/engine/src/v2/npc-messages.ts";
import type { Delivery, WorldState } from "../../../packages/shared/src/index.ts";
import {
  closedKnowledge, closedProps, closedStacks, closedTasks,
} from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  closedStacksKnowledge, closedStacksKnowledgeWithPreview, type ClosedStoryView, type FormalPermitPreview,
} from "../../../content/story/closed-stacks/closed-stacks-knowledge.ts";
import { boot, move, only, post, say, type Fx } from "./closed-stacks-g1b.fixture.ts";
import { isT3CandidateQuestions, t3CompleteAnswers } from "./closed-stacks-t3-test-answers.ts";

interface Person {
  npcId: string;
  name: string;
  locId: string;
  locName: string;
  taskId: string;
  /** 完成到 t7/t8/t9 之前需要先走完的步数（t7=6, t8=7, t9=8）。 */
  advanceTo: number;
  testimonyId: string;
  testimony: string;
  evidenceId: string;
  secret: string;
  /** 交付前连这些答案片段都不能出现在提示里。 */
  forbidden: string[];
  toneWord: string;
  bondWord: string;
  normalPhrase: string;
  guidancePhrase: string;
  partialPhrase: string;
  followupPhrase: string;
  withheldPhrase: string;
}

const PEOPLE: Person[] = [
  {
    npcId: "npc_closed_jin", name: "老赵", locId: "loc_canteen", locName: "一食堂小卖部",
    taskId: "t7", advanceTo: 6, testimonyId: "ts_jin_books",
    testimony: "上周有人卖给我一套馆藏章齐全的《四库全书总目》，穿旧西装。账本最后一笔是 10 月 20 日，之后没再收过馆里的书。",
    evidenceId: "ev_donation_gap",
    secret: "你收了那套馆藏章齐全的《四库全书总目》，账本最后一笔停在 10 月 20 日。",
    forbidden: ["上周有人卖给我", "穿旧西装", "10 月 20 日", "之后没再收过馆里的书"],
    toneWord: "市侩", bondWord: "不知道她叫什么",
    normalPhrase: "按做生意的口气聊",
    guidancePhrase: "先听她问的是收过哪套馆里的书",
    partialPhrase: "对方已经把 1985 年清单缺口摆出来了",
    followupPhrase: "按你已经正式说明的内容回答后续追问",
    withheldPhrase: "先报个价",
  },
  {
    npcId: "npc_closed_lu", name: "老孙", locId: "loc_playground", locName: "操场侧门",
    taskId: "t8", advanceTo: 7, testimonyId: "ts_lu_cart",
    testimony: "18:10 我看见一个穿旧西装的人推着书车从闭架库方向出来。我当时离岗抽烟，没敢跟警察说。",
    evidenceId: "ev_old_books",
    secret: "18:00 到 18:10 你离岗抽烟，所以没敢跟警察说看见了书车。",
    forbidden: ["18:10 我看见", "从闭架库方向", "离岗抽烟", "没敢跟警察说"],
    toneWord: "嘴硬", bondWord: "夜里见过她进出",
    normalPhrase: "按巡逻的口气答",
    guidancePhrase: "先听她问监控缺口，还是 18:10 在侧门的目击",
    partialPhrase: "对方已经拿到旧书商那边的收书账",
    followupPhrase: "按你已经正式说明的内容回答后续追问",
    withheldPhrase: "先说自己什么都没看见",
  },
  {
    npcId: "npc_closed_zhou", name: "陆廷", locId: "loc_teaching_1", locName: "第一教学楼 馆长办公室",
    taskId: "t9", advanceTo: 8, testimonyId: "ts_zhou_timeline",
    testimony: "1985 年捐赠名单是我经手的；17:55 我签了字，18:15 还在校外饭店，服务员能证明。18:20 车才到后门，我只是去找她谈名册。",
    evidenceId: "ev_guard_sighting",
    secret: "",
    forbidden: ["1985 年捐赠名单是我经手的", "17:55 我签了字", "18:20 车才到后门", "我只是去找她谈名册"],
    toneWord: "圆滑", bondWord: "认得她这张脸",
    normalPhrase: "按馆长对学生的客气口气答",
    guidancePhrase: "先听她把保卫处记录和 1985 名单说清",
    partialPhrase: "对方已经把保安 18:10 的目击摆出来",
    followupPhrase: "按你已经正式说明的内容回答后续追问",
    withheldPhrase: "先推给学校处理",
  },
];

const labelOf = (v: ClosedStoryView) => v.persona.find((l) => l.source === "披露阶段")?.text ?? "";
const sourcesOf = (v: ClosedStoryView) => v.stance.map((l) => l.source);
const directOf = (v: ClosedStoryView) => v.stance.find((l) => l.audience === "direct")?.text ?? "";
const bystanderOf = (v: ClosedStoryView) => v.stance.find((l) => l.audience === "bystander")?.text ?? "";
/** 未交付视图里会被模型看到的内容（排除权威段与许可段，那两段本来就是“已获准说的”）。 */
const preDeliveryText = (v: ClosedStoryView) => JSON.stringify([
  v.profile, v.persona, v.stance, v.scene, v.known, v.suspects, v.unknown, v.withheld, v.witnessed,
]);
const T9_PRIVATE_FRAGMENTS = [
  "17:55", "18:15", "饭店", "服务员", "找周文英", "谈名册",
  "我只是去找她", "车才到后门", "1985 年捐赠名单是我经手的",
  "约了人谈", "1985 年的名册",
];

function permitFor(p: Person): FormalPermitPreview {
  return { formalPermit: { taskId: p.taskId, testimonyId: p.testimonyId, directTargetId: p.npcId } };
}

function viewOf(
  base: WorldState, p: Person,
  mutate?: (state: WorldState) => void,
  preview?: FormalPermitPreview,
): ClosedStoryView {
  const state = structuredClone(base);
  mutate?.(state);
  return preview
    ? closedStacksKnowledgeWithPreview(state, p.npcId, preview)!
    : closedStacksKnowledge(state, p.npcId)!;
}

const atTask = (p: Person) => (state: WorldState) => {
  const player = state.room.members.find((m) => m.role === "player")!.actorId;
  state.entities[player]!.attrs["story_step"] = p.taskId;
};
const npcOf = (p: Person) => (state: WorldState) => state.entities[p.npcId]!;

it("三人五态投影：普通/引导/部分/当轮正式/已交付追问，各有语气与信息边界", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177-project-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    for (const p of PEOPLE) {
      // 1) 普通交流：自然答话，不提前进入引导，也不泄露交付前的答案或 secret。
      const normal = viewOf(base, p);
      expect(labelOf(normal), p.npcId).toContain("普通交流");
      expect(directOf(normal), p.npcId).toContain(p.normalPhrase);
      expect(sourcesOf(normal), p.npcId).toEqual(["直问", "旁听"]);
      expect(bystanderOf(normal), p.npcId).toContain("不要替别人回答");
      expect(normal.persona.map((l) => l.source), p.npcId).toEqual(["人物设定", "关系", "语气", "压力", "披露阶段"]);
      expect(JSON.stringify(normal.persona), p.npcId).toContain(p.toneWord);
      expect(JSON.stringify(normal.persona), p.npcId).toContain(p.bondWord);
      expect(normal.authoritative, p.npcId).toEqual([]);
      for (const phrase of p.forbidden) expect(preDeliveryText(normal), `${p.npcId} 普通态泄露答案`).not.toContain(phrase);
      if (p.secret) expect(preDeliveryText(normal), `${p.npcId} 普通态泄露 secret`).not.toContain(p.secret);

      // 2) 引导：本人就是当前调查目标时只换策略，不给新知识，也不解除“不能主动说”。
      const guidance = viewOf(base, p, atTask(p));
      expect(labelOf(guidance), p.npcId).toContain("引导");
      expect(directOf(guidance), p.npcId).toContain(p.guidancePhrase);
      expect(guidance.authoritative, p.npcId).toEqual([]);
      expect(guidance.withheld.length, `${p.npcId} 未交付前 withheld 不能为空`).toBeGreaterThan(0);
      for (const phrase of p.forbidden) expect(preDeliveryText(guidance), `${p.npcId} 引导态泄露答案`).not.toContain(phrase);

      // 3) 部分披露：只出示了对应证据，仍不把证词整段交出。
      const partial = viewOf(base, p, (state) => { npcOf(p)(state).attrs["story_known_evidence"] = p.evidenceId; });
      expect(labelOf(partial), p.npcId).toContain("部分披露");
      expect(directOf(partial), p.npcId).toContain(p.partialPhrase);
      expect(JSON.stringify(partial.known), p.npcId).toContain("对方已经向你出示过");
      expect(partial.authoritative, p.npcId).toEqual([]);
      for (const phrase of p.forbidden) expect(preDeliveryText(partial), `${p.npcId} 部分态泄露答案`).not.toContain(phrase);
      if (p.npcId === "npc_closed_zhou") {
        for (const v of [normal, guidance, partial]) {
          for (const fragment of T9_PRIVATE_FRAGMENTS) {
            expect(preDeliveryText(v), `${p.npcId} 未授权态泄露 ${fragment}`).not.toContain(fragment);
          }
        }
        expect(JSON.stringify(guidance.known), p.npcId).toContain("保卫处记录显示，馆长 18:20 到过图书馆后门。");
        expect(JSON.stringify(guidance.known), p.npcId).toContain("1985 年古籍捐赠仪式由你经手。");
        const t9Partial = viewOf(base, p, (state) => {
          atTask(p)(state);
          npcOf(p)(state).attrs["story_known_evidence"] = p.evidenceId;
        });
        expect(labelOf(t9Partial), p.npcId).toContain("部分披露");
        expect(JSON.stringify(t9Partial.known), p.npcId).toContain("保卫处记录显示，馆长 18:20 到过图书馆后门。");
        for (const fragment of T9_PRIVATE_FRAGMENTS) {
          expect(preDeliveryText(t9Partial), `${p.npcId} 证据部分态泄露 ${fragment}`).not.toContain(fragment);
        }
      }

      // 4) 当轮正式许可：只作纯函数预演；默认视图始终无许可，作用域不匹配也拿不到。
      const formalBase = viewOf(base, p, atTask(p), permitFor(p));
      expect(labelOf(formalBase), p.npcId).toContain("引导");
      const formal = formalBase.permitCandidate!;
      expect(labelOf(formal), p.npcId).toContain("当轮正式披露");
      expect(directOf(formal), p.npcId).toContain("明确许可");
      expect(formal.permit!.required[0]!.text, p.npcId).toBe(p.testimony);
      expect(formal.permit!.required[0]!.source, p.npcId).toBe("本人陈述");
      expect(formal.authoritative, p.npcId).toEqual([]);
      expect(formal.withheld, `${p.npcId} 许可与 withheld 不能同轮`).toEqual([]);
      expect(viewOf(base, p, undefined, permitFor(p)).permitCandidate, `${p.npcId} 开局不给许可`).toBeUndefined();
      expect(viewOf(base, p, atTask(p), { formalPermit: { taskId: "t1", testimonyId: p.testimonyId, directTargetId: p.npcId } }).permitCandidate).toBeUndefined();
      expect(viewOf(base, p, atTask(p), { formalPermit: { taskId: p.taskId, testimonyId: p.testimonyId, directTargetId: "npc_closed_lin" } }).permitCandidate).toBeUndefined();

      // 5) 已交付后追问：权威段来自真实交付记录，照原话答、不重索、不补新细节。
      const followup = viewOf(base, p, (state) => { npcOf(p)(state).attrs["story_testimony"] = p.testimonyId; });
      expect(labelOf(followup), p.npcId).toContain("已交付后追问");
      expect(directOf(followup), p.npcId).toContain(p.followupPhrase);
      expect(JSON.stringify(followup.authoritative), p.npcId).toContain(p.testimony);
      expect(JSON.stringify(followup.authoritative), p.npcId).toContain("本人陈述");
      expect(followup.withheld, `${p.npcId} 已交付不应再重索`).toEqual([]);
      expect(preDeliveryText(followup), p.npcId).not.toContain(p.withheldPhrase);
      if (p.secret) expect(JSON.stringify(followup), p.npcId).not.toContain(p.secret);
      // 已交付后即便再给旧证据/旧许可，也不退回“部分披露”；许可不再成立。
      const deliveredAndEvidence = viewOf(base, p, (state) => {
        npcOf(p)(state).attrs["story_known_evidence"] = p.evidenceId;
        npcOf(p)(state).attrs["story_testimony"] = p.testimonyId;
      });
      expect(labelOf(deliveredAndEvidence), p.npcId).toContain("已交付后追问");
      const deliveredPreview = viewOf(base, p, (state) => {
        atTask(p)(state);
        npcOf(p)(state).attrs["story_testimony"] = p.testimonyId;
      }, permitFor(p));
      expect(deliveredPreview.permitCandidate, `${p.npcId} 已交付不再发许可`).toBeUndefined();
      expect(labelOf(deliveredPreview), p.npcId).toContain("已交付后追问");

      // 每种态都同时给直问与旁听两行。
      for (const v of [normal, guidance, partial, formal, followup]) {
        expect(sourcesOf(v), p.npcId).toEqual(["直问", "旁听"]);
      }
    }
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("组装消息：直问与旁听按受众裁剪，阶段行正确，许可段只在候选出现", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177-messages-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    const player = base.room.members.find((m) => m.role === "player")!.actorId;
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
    const present = Object.values(base.entities).map((e) => ({ id: e.id, name: e.name, kind: e.kind }));
    const delivery = (p: Person): Delivery => ({
      to: p.npcId, speaker: player, utteranceId: "u177", mode: "addressed", target: p.npcId,
      channels: ["content"], content: "我来问一句。",
    });
    const systemsOf = (p: Person, state: WorldState, story: ClosedStoryView | undefined, all: Delivery[]) => buildNpcMessages({
      npcId: p.npcId, npcName: p.name, state, deliveries: all.filter((d) => d.to === p.npcId),
      sceneText: "", memoryText: "", streak: 0, playerPresent: true, hardCapReached: false, listening: false,
      present, loc: { locId: p.locId, locName: p.locName }, story,
    }, modes, policy).filter((m) => m.role === "system").map((m) => m.content).join("\n");

    for (const p of PEOPLE) {
      // 旁听：没有直问投递，只渲染旁听边界行。
      const normalBystander = systemsOf(p, structuredClone(base), viewOf(base, p), []);
      expect(normalBystander, p.npcId).toContain("本轮阶段：普通交流");
      expect(normalBystander, p.npcId).toContain("你只是旁听时");
      expect(normalBystander, p.npcId).not.toContain("她直接问你时");

      // 直问：渲染直问边界行，不含旁听行。
      const normalDirect = systemsOf(p, structuredClone(base), viewOf(base, p), [delivery(p)]);
      expect(normalDirect, p.npcId).toContain("本轮阶段：普通交流");
      expect(normalDirect, p.npcId).toContain("她直接问你时");
      expect(normalDirect, p.npcId).not.toContain("你只是旁听时");
      expect(normalDirect, p.npcId).toContain(p.normalPhrase);

      // 引导 / 部分：阶段行与对应边界行。
      const guidanceState = structuredClone(base);
      atTask(p)(guidanceState);
      const guidance = systemsOf(p, guidanceState, closedStacksKnowledge(guidanceState, p.npcId)!, [delivery(p)]);
      expect(guidance, p.npcId).toContain("本轮阶段：引导");
      expect(guidance, p.npcId).toContain(p.guidancePhrase);

      const partialState = structuredClone(base);
      npcOf(p)(partialState).attrs["story_known_evidence"] = p.evidenceId;
      const partial = systemsOf(p, partialState, closedStacksKnowledge(partialState, p.npcId)!, [delivery(p)]);
      expect(partial, p.npcId).toContain("本轮阶段：部分披露");
      expect(partial, p.npcId).toContain(p.partialPhrase);

      // 默认（无许可）视图即使在任务步也只给引导，不出现许可段。
      const noPermit = systemsOf(p, guidanceState, closedStacksKnowledge(guidanceState, p.npcId)!, [delivery(p)]);
      expect(noPermit, p.npcId).not.toContain("【剧情·本轮许可（脚本真源）】");

      // 当轮正式：许可候选 + 本轮唯一公开直问才换成完整许可段，原文来自剧本真源。
      const formalState = structuredClone(base);
      atTask(p)(formalState);
      const formalStory = closedStacksKnowledgeWithPreview(formalState, p.npcId, permitFor(p))!.permitCandidate!;
      const formal = systemsOf(p, formalState, formalStory, [delivery(p)]);
      expect(formal, p.npcId).toContain("本轮阶段：当轮正式披露");
      expect(formal, p.npcId).toContain("【剧情·本轮许可（脚本真源）】");
      expect(formal, p.npcId).toContain(p.testimony);
      expect(formal, p.npcId).not.toContain("【已发生·已确认优先】");
      // 旁听/无直问时回退默认投影，不出现许可段。
      const formalBystander = systemsOf(p, formalState, closedStacksKnowledgeWithPreview(formalState, p.npcId, permitFor(p))!, []);
      expect(formalBystander, p.npcId).toContain("本轮阶段：引导");
      expect(formalBystander, p.npcId).not.toContain("【剧情·本轮许可（脚本真源）】");

      // 已交付后追问：权威段出现，许可段不出现；追问不再重索。
      const doneState = structuredClone(base);
      npcOf(p)(doneState).attrs["story_testimony"] = p.testimonyId;
      const done = systemsOf(p, doneState, closedStacksKnowledge(doneState, p.npcId)!, [delivery(p)]);
      expect(done, p.npcId).toContain("本轮阶段：已交付后追问");
      expect(done, p.npcId).toContain("【已发生·已确认优先】");
      expect(done, p.npcId).toContain("本人陈述");
      expect(done, p.npcId).not.toContain("【剧情·本轮许可（脚本真源）】");
      expect(done, p.npcId).not.toContain(p.withheldPhrase);
    }
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("同场隔离：三人的私有证词与 secret 不互相投影，同屋角色也不串", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177-isolation-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    const delivered = structuredClone(base);
    for (const p of PEOPLE) delivered.entities[p.npcId]!.attrs["story_testimony"] = p.testimonyId;

    const view = (npcId: string) => closedStacksKnowledge(delivered, npcId)!;

    // 各自拿得到本人的证词，拿不到别人的。
    for (const owner of PEOPLE) {
      expect(JSON.stringify(view(owner.npcId).authoritative), owner.npcId).toContain(owner.testimony);
      for (const other of PEOPLE) {
        if (other.npcId === owner.npcId) continue;
        expect(JSON.stringify(view(other.npcId)), `${other.npcId} 串到 ${owner.npcId} 的证词`).not.toContain(owner.testimony);
      }
      // 同屋角色：一食堂的老赵 ↔ 陈默；第一教学楼的陆廷 ↔ 顾青。
      const sameScene = owner.npcId === "npc_closed_jin" ? "npc_closed_ma"
        : owner.npcId === "npc_closed_zhou" ? "npc_closed_yan" : undefined;
      if (sameScene) {
        expect(JSON.stringify(view(sameScene)), `${sameScene} 串到同屋 ${owner.npcId} 的证词`).not.toContain(owner.testimony);
      }
    }

    // 所有 secret 在任何角色的视图里都不出现。
    for (const doc of closedKnowledge) {
      for (const viewer of closedKnowledge) {
        for (const secret of doc.secret) {
          expect(JSON.stringify(view(viewer.npcId)), `${viewer.npcId} 看到 ${doc.npcId} 的 secret`).not.toContain(secret);
        }
      }
    }

    // 证词只认本人：只交付老赵一人时，老孙/陆廷仍停在普通交流，也不会带出别人的内容。
    const onlyJin = structuredClone(base);
    onlyJin.entities["npc_closed_jin"]!.attrs["story_testimony"] = "ts_jin_books";
    expect(labelOf(closedStacksKnowledge(onlyJin, "npc_closed_jin")!)).toContain("已交付后追问");
    expect(labelOf(closedStacksKnowledge(onlyJin, "npc_closed_lu")!)).toContain("普通交流");
    expect(labelOf(closedStacksKnowledge(onlyJin, "npc_closed_zhou")!)).toContain("普通交流");
    expect(JSON.stringify(closedStacksKnowledge(onlyJin, "npc_closed_lu")!.authoritative)).not.toContain("四库全书总目");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

async function advanceTo(f: Fx, startIndex: number, targetIndex: number): Promise<void> {
  f.deps.storyJudge = {
    decide: async (_context: Record<string, unknown>, questions: Record<string, unknown>) => {
      if (isT3CandidateQuestions(questions)) return { answers: t3CompleteAnswers() };
      return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
    },
  };
  for (let index = startIndex; index < targetIndex; index += 1) {
    const task = closedTasks[index]!;
    for (const prop of closedProps.filter((entry) => entry.taskIds.includes(task.id))) {
      await move(f, prop.locId);
      const inspected = await post(f, `${f.path}/story/inspect`, { step: task.id, propId: prop.id });
      expect(inspected.statusCode, `${task.id} inspect: ${inspected.body}`).toBe(200);
    }
    await move(f, task.doneAtLoc);
    const verified = await post(f, `${f.path}/story/verify`, {
      step: task.id,
      ...(task.doneOnTalk ? { target: task.doneOnTalk } : {}),
      text: task.verify.claims.join("；"),
      clientTurnId: `p177-${task.id}`,
    });
    expect(verified.statusCode, `${task.id} verify: ${verified.body}`).toBe(200);
    expect(verified.json().accepted, `${task.id} verify: ${verified.body}`).toBe(true);
  }
}

it("真实入口→模型端口替身：三人在各自任务步的实时输入带阶段行、边界行且不泄答案", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177-entry-"));
  const f = await boot(dataDir);
  try {
    let advanced = 0;
    for (const p of PEOPLE) {
      await advanceTo(f, advanced, p.advanceTo);
      advanced = p.advanceTo;
      await move(f, p.locId);
      const round = await say(f, p.npcId, "我问一句。", "addressed", `p177-say-${p.npcId}`);
      const prompt = only(round.calls, p.npcId).prompt;
      expect(prompt, p.npcId).toContain("本轮阶段：引导");
      expect(prompt, p.npcId).toContain("【剧情·你的人物设定】");
      expect(prompt, p.npcId).toContain("【剧情·本轮行为边界】");
      expect(prompt, p.npcId).toContain(p.guidancePhrase);
      for (const phrase of p.forbidden) expect(prompt, `${p.npcId} 实时输入泄题`).not.toContain(phrase);
      if (p.secret) expect(prompt, `${p.npcId} 实时输入泄 secret`).not.toContain(p.secret);
      expect(prompt, `${p.npcId} 实时输入带证词 id`).not.toMatch(/ts_[a-z_]+/);
    }
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 120_000);
