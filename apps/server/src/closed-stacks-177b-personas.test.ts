/**
 * #177 第二批独立验收：顾青（t5 私配钥匙 / t13 对质）与老许（t4 法医 / t11 账本 / t12 物证 / t14 闭合）。
 *
 * 重点是多轮核对：每个任务分别验证交付前后、以及本人再次成为当前目标时的投影；
 * 区分“玩家持有证据”与“本人已见证据”、“当轮许可”与“历史已交付”，
 * 断言先前证词不会泄露后续答案、也不会要求玩家重交旧证据。
 * 只用真实投影 + 真实消息装配 + 真实 HTTP 入口→模型端口替身；不调真实模型、不伪造证据。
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
import { T9_COMPLETE } from "./closed-stacks-g5a3b.fixture.ts";

interface LaterTask {
  taskId: string;
  index: number;
  testimonyId: string;
  testimony: string;
  /** 该任务证词里的答案片段：交付前不得出现在提示里。 */
  fragments: string[];
}

interface Person {
  npcId: string;
  name: string;
  locId: string;
  locName: string;
  firstTaskId: string;
  firstTaskIndex: number;
  firstTestimonyId: string;
  firstTestimony: string;
  partialEvidence: string;
  later: LaterTask[];
  toneWord: string;
  bondWord: string;
  normalPhrase: string;
  guidancePhrase: string;
  partialPhrase: string;
  followupPhrase: string;
  /** 首个任务交付前必须仍在“不能主动说”里的片段。 */
  withheldPhrase: string;
}

const PEOPLE: Person[] = [
  {
    npcId: "npc_closed_yan", name: "顾青",
    locId: "loc_teaching_1", locName: "第一教学楼 古籍部",
    firstTaskId: "t5", firstTaskIndex: 4,
    firstTestimonyId: "ts_yan_key",
    firstTestimony: "10 月 12 日我确实配过一把闭架库钥匙。部门钥匙一用就会登记，我不想留下记录。",
    partialEvidence: "ev_key_machine",
    later: [{
      taskId: "t13", index: 12, testimonyId: "ts_yan_selfdefense",
      testimony: "我不承认杀人。周文英先拿铜书压砸我，我只是自卫。",
      fragments: ["自卫", "铜书压砸我", "我不承认杀人"],
    }],
    toneWord: "版本学", bondWord: "见过她",
    normalPhrase: "按体面人的口气聊版本学和捐赠",
    guidancePhrase: "先听她把旧钥匙机记录和法医判断说清",
    partialPhrase: "对方已经把旧钥匙机登记摆出来",
    followupPhrase: "按你已经正式说明的内容回答后续追问",
    withheldPhrase: "被问到时先绕开",
  },
  {
    npcId: "npc_closed_bai", name: "老许",
    locId: "loc_health", locName: "校医院走廊",
    firstTaskId: "t4", firstTaskIndex: 3,
    firstTestimonyId: "ts_bai_forensic",
    firstTestimony: "先前说‘从里面锁’只是我的判断，没人亲眼看见。法医说后脑被从后上方一击，几秒内失去意识——她不可能自己锁门。",
    partialEvidence: "ev_door_lock",
    later: [
      {
        taskId: "t11", index: 10, testimonyId: "ts_bai_ledger",
        testimony: "账本最后一笔是 10 月 20 日，之后没有交易。铁皮盒里的收据和现金对得上，她在给别人留后路。",
        fragments: ["账本最后一笔是 10 月 20 日", "铁皮盒里的收据和现金对得上", "她在给别人留后路"],
      },
      {
        taskId: "t12", index: 11, testimonyId: "ts_bai_forensic_items",
        testimony: "书车夹层有黄铜屑，铜书压上有两个人的指纹，门钥匙在古籍部办公室，钥匙机登记本上是同一个人的字。",
        fragments: ["书车夹层有黄铜屑", "铜书压上有两个人的指纹", "门钥匙在古籍部办公室"],
      },
      {
        taskId: "t14", index: 13, testimonyId: "ts_bai_closed",
        testimony: "指纹、门钥匙、钥匙机记录对上了。古籍部老师要求见律师，证据链已经闭合。",
        fragments: ["证据链已经闭合", "要求见律师"],
      },
    ],
    toneWord: "按程序", bondWord: "允许她看证物袋",
    normalPhrase: "按老刑警的口气简短答",
    guidancePhrase: "先听她把门锁划痕和刷卡记录说清",
    partialPhrase: "对方已经把门锁划痕摆出来",
    followupPhrase: "按你已经正式说明的内容回答后续追问",
    withheldPhrase: "不凭口供定案",
  },
];

const labelOf = (v: ClosedStoryView) => v.persona.find((l) => l.source === "披露阶段")?.text ?? "";
const sourcesOf = (v: ClosedStoryView) => v.stance.map((l) => l.source);
const directOf = (v: ClosedStoryView) => v.stance.find((l) => l.audience === "direct")?.text ?? "";
const bystanderOf = (v: ClosedStoryView) => v.stance.find((l) => l.audience === "bystander")?.text ?? "";
const preDeliveryText = (v: ClosedStoryView) => JSON.stringify([
  v.profile, v.persona, v.stance, v.known, v.suspects, v.unknown, v.withheld, v.witnessed,
]);
/** 所有后续证词的答案片段：首次交付前任何视图都不该出现。 */
const allFragments = (p: Person) => p.later.flatMap((later) => later.fragments);
/** 从“本次再次成为目标”起尚未交付的答案片段：更早的证词已交付，允许出现在权威段。 */
const pendingFragments = (p: Person, current: LaterTask) =>
  p.later.filter((entry) => entry.index >= current.index).flatMap((entry) => entry.fragments);

function permitFor(p: Person, over: Partial<{ taskId: string; testimonyId: string; directTargetId: string }> = {}): FormalPermitPreview {
  return {
    formalPermit: {
      taskId: over.taskId ?? p.firstTaskId,
      testimonyId: over.testimonyId ?? p.firstTestimonyId,
      directTargetId: over.directTargetId ?? p.npcId,
    },
  };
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

const atStep = (stepId: string) => (state: WorldState) => {
  const player = state.room.members.find((m) => m.role === "player")!.actorId;
  state.entities[player]!.attrs["story_step"] = stepId;
};
const npcOf = (p: Person) => (state: WorldState) => state.entities[p.npcId]!;

it("两人五态：玩家持有 vs 本人已见、当轮许可 vs 历史已交付，且不泄后续答案", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177b-modes-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    const player = base.room.members.find((m) => m.role === "player")!.actorId;
    for (const p of PEOPLE) {
      const secrets = closedKnowledge.find((doc) => doc.npcId === p.npcId)!.secret;

      // 1) 普通交流：不提前进入引导，也不带后续答案。
      const normal = viewOf(base, p);
      expect(labelOf(normal), p.npcId).toContain("普通交流");
      expect(directOf(normal), p.npcId).toContain(p.normalPhrase);
      expect(sourcesOf(normal), p.npcId).toEqual(["直问", "旁听"]);
      expect(bystanderOf(normal), p.npcId).toContain("不要替别人回答");
      expect(normal.persona.map((l) => l.source), p.npcId).toEqual(["人物设定", "关系", "语气", "压力", "披露阶段"]);
      expect(JSON.stringify(normal.persona), p.npcId).toContain(p.toneWord);
      expect(JSON.stringify(normal.persona), p.npcId).toContain(p.bondWord);
      expect(normal.authoritative, p.npcId).toEqual([]);
      for (const fragment of allFragments(p)) expect(preDeliveryText(normal), `${p.npcId} 普通态泄后续答案`).not.toContain(fragment);
      for (const secret of secrets) expect(preDeliveryText(normal), `${p.npcId} 普通态泄 secret`).not.toContain(secret);

      // 2) 引导：首次成为当前目标，只换策略；首个任务的 withheld 仍保留。
      const guidance = viewOf(base, p, atStep(p.firstTaskId));
      expect(labelOf(guidance), p.npcId).toContain("引导");
      expect(directOf(guidance), p.npcId).toContain(p.guidancePhrase);
      expect(guidance.authoritative, p.npcId).toEqual([]);
      expect(JSON.stringify(guidance.withheld), p.npcId).toContain(p.withheldPhrase);
      for (const fragment of allFragments(p)) expect(preDeliveryText(guidance), `${p.npcId} 引导态泄后续答案`).not.toContain(fragment);

      // 3) 玩家持有证据 ≠ 本人已见：只写玩家 story_evidence 不改变阶段。
      const playerHeld = viewOf(base, p, (state) => {
        atStep(p.firstTaskId)(state);
        state.entities[player]!.attrs["story_evidence"] = p.partialEvidence;
      });
      expect(labelOf(playerHeld), `${p.npcId} 玩家持有不应触发部分披露`).toContain("引导");
      expect(JSON.stringify(playerHeld.known), p.npcId).not.toContain("对方已经向你出示过");

      // 4) 本人已见：真实写 story_known_evidence 才进入部分披露。
      const partial = viewOf(base, p, (state) => {
        atStep(p.firstTaskId)(state);
        npcOf(p)(state).attrs["story_known_evidence"] = p.partialEvidence;
      });
      expect(labelOf(partial), p.npcId).toContain("部分披露");
      expect(directOf(partial), p.npcId).toContain(p.partialPhrase);
      expect(JSON.stringify(partial.known), p.npcId).toContain("对方已经向你出示过");
      expect(partial.authoritative, p.npcId).toEqual([]);
      for (const fragment of allFragments(p)) expect(preDeliveryText(partial), `${p.npcId} 部分态泄后续答案`).not.toContain(fragment);

      // 5) 当轮正式许可：只绑首个任务，默认视图无许可，许可原文来自剧本真源。
      const formalBase = viewOf(base, p, atStep(p.firstTaskId), permitFor(p));
      expect(labelOf(formalBase), p.npcId).toContain("引导");
      const formal = formalBase.permitCandidate!;
      expect(labelOf(formal), p.npcId).toContain("当轮正式披露");
      expect(directOf(formal), p.npcId).toContain("明确许可");
      expect(formal.permit!.required[0]!.text, p.npcId).toBe(p.firstTestimony);
      expect(formal.permit!.required[0]!.source, p.npcId).toBe("本人陈述");
      expect(formal.authoritative, p.npcId).toEqual([]);
      // 顾青的旧账 withheld 与配钥匙许可不同题：不能为许可提前撤除（t13 前必须保留），故同轮并存。
      if (p.npcId === "npc_closed_yan") expect(JSON.stringify(formal.withheld), p.npcId).toContain("被问到时先绕开");
      else expect(formal.withheld, p.npcId).toEqual([]);
      expect(viewOf(base, p, undefined, permitFor(p)).permitCandidate, `${p.npcId} 开局不给许可`).toBeUndefined();
      expect(viewOf(base, p, atStep(p.firstTaskId), permitFor(p, { taskId: "t1" })).permitCandidate).toBeUndefined();
      expect(viewOf(base, p, atStep(p.firstTaskId), permitFor(p, { directTargetId: "npc_closed_lin" })).permitCandidate).toBeUndefined();

      // 6) 已交付后追问：只含首个证词，不含后续任务的答案；不退回部分披露、不再发许可。
      const followup = viewOf(base, p, (state) => { npcOf(p)(state).attrs["story_testimony"] = p.firstTestimonyId; });
      expect(labelOf(followup), p.npcId).toContain("已交付后追问");
      expect(directOf(followup), p.npcId).toContain(p.followupPhrase);
      expect(JSON.stringify(followup.authoritative), p.npcId).toContain(p.firstTestimony);
      expect(JSON.stringify(followup.authoritative), p.npcId).toContain("本人陈述");
      for (const later of p.later) expect(JSON.stringify(followup.authoritative), `${p.npcId} 提前交付 ${later.taskId}`).not.toContain(later.testimony);
      // 追问口径不要求重交旧证据：后续只按程序接新物证。
      expect(directOf(followup), p.npcId).toContain("不用再交");
      expect(directOf(followup), p.npcId).not.toContain("门锁划痕");
      expect(directOf(followup), p.npcId).not.toContain("旧钥匙机");
      const deliveredAndEvidence = viewOf(base, p, (state) => {
        npcOf(p)(state).attrs["story_known_evidence"] = p.partialEvidence;
        npcOf(p)(state).attrs["story_testimony"] = p.firstTestimonyId;
      });
      expect(labelOf(deliveredAndEvidence), p.npcId).toContain("已交付后追问");
      const deliveredPreview = viewOf(base, p, (state) => {
        atStep(p.firstTaskId)(state);
        npcOf(p)(state).attrs["story_testimony"] = p.firstTestimonyId;
      }, permitFor(p));
      expect(deliveredPreview.permitCandidate, `${p.npcId} 已交付不再发许可`).toBeUndefined();
      expect(labelOf(deliveredPreview), p.npcId).toContain("已交付后追问");

      // 7) 再次成为当前目标：保留旧证词，本轮按新主题引导；后续答案仍不出现。
      for (const later of p.later) {
        const retarget = viewOf(base, p, atStep(later.taskId));
        expect(labelOf(retarget), `${p.npcId} ${later.taskId} 再次成为目标`).toContain("引导");
        expect(JSON.stringify(retarget.authoritative), p.npcId).not.toContain(later.testimony);
        for (const fragment of pendingFragments(p, later)) {
          expect(preDeliveryText(retarget), `${p.npcId} ${later.taskId} 泄后续答案`).not.toContain(fragment);
        }
        const candidate = viewOf(base, p, atStep(later.taskId), permitFor(p, {
          taskId: later.taskId, testimonyId: later.testimonyId,
        })).permitCandidate!;
        expect(labelOf(candidate)).toContain("当轮正式");
        expect(candidate.permit?.exact?.content).toBe(later.testimony);
        expect(JSON.stringify(candidate.authoritative)).toContain(p.firstTestimony);
        expect(viewOf(base, p, atStep(later.taskId), permitFor(p, { taskId: later.taskId })).permitCandidate).toBeUndefined();
      }
    }
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("组装消息与旁听：阶段行/边界行按受众裁剪，许可段只在候选+直问出现", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177b-messages-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    const player = base.room.members.find((m) => m.role === "player")!.actorId;
    const modes = await loadModes("content/v2/utterance-modes.json");
    const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
    const present = Object.values(base.entities).map((e) => ({ id: e.id, name: e.name, kind: e.kind }));
    const delivery = (p: Person): Delivery => ({
      to: p.npcId, speaker: player, utteranceId: "u177b", mode: "addressed", target: p.npcId,
      channels: ["content"], content: "我来核对一件事。",
    });
    const systemsOf = (p: Person, state: WorldState, story: ClosedStoryView | undefined, all: Delivery[]) => buildNpcMessages({
      npcId: p.npcId, npcName: p.name, state, deliveries: all.filter((d) => d.to === p.npcId),
      sceneText: "", memoryText: "", streak: 0, playerPresent: true, hardCapReached: false, listening: false,
      present, loc: { locId: p.locId, locName: p.locName }, story,
    }, modes, policy).filter((m) => m.role === "system").map((m) => m.content).join("\n");

    for (const p of PEOPLE) {
      const normalBystander = systemsOf(p, structuredClone(base), viewOf(base, p), []);
      expect(normalBystander, p.npcId).toContain("本轮阶段：普通交流");
      expect(normalBystander, p.npcId).toContain("你只是旁听时");
      expect(normalBystander, p.npcId).not.toContain("她直接问你时");

      const normal = systemsOf(p, structuredClone(base), viewOf(base, p), [delivery(p)]);
      expect(normal, p.npcId).toContain("本轮阶段：普通交流");
      expect(normal, p.npcId).toContain("她直接问你时");
      expect(normal, p.npcId).not.toContain("你只是旁听时");
      expect(normal, p.npcId).toContain(p.normalPhrase);

      const guidanceState = structuredClone(base);
      atStep(p.firstTaskId)(guidanceState);
      const guidance = systemsOf(p, guidanceState, closedStacksKnowledge(guidanceState, p.npcId)!, [delivery(p)]);
      expect(guidance, p.npcId).toContain("本轮阶段：引导");
      expect(guidance, p.npcId).toContain(p.guidancePhrase);

      const partialState = structuredClone(base);
      atStep(p.firstTaskId)(partialState);
      npcOf(p)(partialState).attrs["story_known_evidence"] = p.partialEvidence;
      const partial = systemsOf(p, partialState, closedStacksKnowledge(partialState, p.npcId)!, [delivery(p)]);
      expect(partial, p.npcId).toContain("本轮阶段：部分披露");
      expect(partial, p.npcId).toContain(p.partialPhrase);

      // 当轮正式：候选 + 本轮唯一公开直问才出许可段；无直问回退引导。
      const formalState = structuredClone(base);
      atStep(p.firstTaskId)(formalState);
      const formalOuter = closedStacksKnowledgeWithPreview(formalState, p.npcId, permitFor(p))!;
      const formal = systemsOf(p, formalState, formalOuter, [delivery(p)]);
      expect(formal, p.npcId).toContain("本轮阶段：当轮正式披露");
      expect(formal, p.npcId).toContain("【剧情·本轮许可（脚本真源）】");
      expect(formal, p.npcId).toContain(p.firstTestimony);
      expect(formal, p.npcId).not.toContain("【已发生·已确认优先】");
      const formalBystander = systemsOf(p, formalState, formalOuter, []);
      expect(formalBystander, p.npcId).toContain("本轮阶段：引导");
      expect(formalBystander, p.npcId).not.toContain("【剧情·本轮许可（脚本真源）】");
      // 默认视图（无候选）不出现许可段。
      expect(systemsOf(p, formalState, closedStacksKnowledge(formalState, p.npcId)!, [delivery(p)]), p.npcId)
        .not.toContain("【剧情·本轮许可（脚本真源）】");

      // 已交付后追问：权威段出现、许可段不出现；再次成为目标时同样不泄后续答案。
      const doneState = structuredClone(base);
      npcOf(p)(doneState).attrs["story_testimony"] = p.firstTestimonyId;
      const done = systemsOf(p, doneState, closedStacksKnowledge(doneState, p.npcId)!, [delivery(p)]);
      expect(done, p.npcId).toContain("本轮阶段：已交付后追问");
      expect(done, p.npcId).toContain("【已发生·已确认优先】");
      expect(done, p.npcId).toContain("本人陈述");
      expect(done, p.npcId).not.toContain("【剧情·本轮许可（脚本真源）】");
      expect(done, p.npcId).toContain(p.followupPhrase);

      for (const later of p.later) {
        const retargetState = structuredClone(base);
        atStep(later.taskId)(retargetState);
        const retarget = systemsOf(p, retargetState, closedStacksKnowledge(retargetState, p.npcId)!, [delivery(p)]);
        expect(retarget, `${p.npcId} ${later.taskId}`).toContain("本轮阶段：引导");
        for (const fragment of pendingFragments(p, later)) expect(retarget, `${p.npcId} ${later.taskId} 消息泄后续答案`).not.toContain(fragment);
      }
    }
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("同场隔离：顾青与陆廷同场不串证词与 secret，老许不取他人内容", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177b-isolation-"));
  const f = await boot(dataDir);
  try {
    const base = await f.deps.store.snapshot(f.roomId);
    const delivered = structuredClone(base);
    delivered.entities["npc_closed_yan"]!.attrs["story_testimony"] = "ts_yan_key,ts_yan_selfdefense";
    delivered.entities["npc_closed_zhou"]!.attrs["story_testimony"] = "ts_zhou_timeline";
    const view = (npcId: string) => closedStacksKnowledge(delivered, npcId)!;

    expect(JSON.stringify(view("npc_closed_yan").authoritative)).toContain("10 月 12 日我确实配过一把闭架库钥匙");
    expect(JSON.stringify(view("npc_closed_yan").authoritative)).toContain("我不承认杀人");
    // 同场（第一教学楼）的陆廷看不到顾青的证词；顾青也看不到陆廷的时间线。
    expect(JSON.stringify(view("npc_closed_zhou")), "陆廷串到顾青证词").not.toContain("我不承认杀人");
    expect(JSON.stringify(view("npc_closed_zhou"))).not.toContain("10 月 12 日我确实配过一把闭架库钥匙");
    expect(JSON.stringify(view("npc_closed_yan"))).not.toContain("1985 年捐赠名单是我经手的");
    // 老许（校医院）不取顾青/陆廷内容。
    expect(JSON.stringify(view("npc_closed_bai"))).not.toContain("我不承认杀人");
    expect(JSON.stringify(view("npc_closed_bai"))).not.toContain("1985 年捐赠名单是我经手的");

    // 所有 secret 在任何角色视图里都不出现。
    for (const doc of closedKnowledge) {
      for (const viewer of closedKnowledge) {
        for (const secret of doc.secret) {
          expect(JSON.stringify(view(viewer.npcId)), `${viewer.npcId} 看到 ${doc.npcId} 的 secret`).not.toContain(secret);
        }
      }
    }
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
      if (Object.keys(questions).sort().join(",") === "A,B,X") return { answers: T9_COMPLETE };
      return { answers: { verdict: { type: "choice", choice: "accept", probabilities: { accept: 1, reject: 0 } }, complete: { type: "noul", noul: 1 } } };
    },
  };
  for (let index = startIndex; index < targetIndex; index += 1) {
    await verifyTask(f, closedTasks[index]!, `p177b-${closedTasks[index]!.id}`);
  }
}

async function verifyTask(f: Fx, task: (typeof closedTasks)[number], turnId: string): Promise<void> {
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
    clientTurnId: turnId,
  });
  expect(verified.statusCode, `${task.id} verify: ${verified.body}`).toBe(200);
  expect(verified.json().accepted, `${task.id} verify: ${verified.body}`).toBe(true);
}

const task = (taskId: string) => closedTasks.find((entry) => entry.id === taskId)!;

it("真实入口→模型端口替身：六次核对逐项验证交付前后与再次成为目标（不泄后续答案、不重索旧证据）", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "galgame-p177b-chain-"));
  const f = await boot(dataDir);
  try {
    const sayTo = async (npcId: string, locId: string, id: string) => {
      await move(f, locId);
      const round = await say(f, npcId, "我来核对一件事。", "addressed", `p177b-${id}`);
      return only(round.calls, npcId).prompt;
    };

    // t4 交付前（引导）：不能提前说出伤情结论；程序边界仍在。
    await advanceTo(f, 0, 3);
    const baiBefore4 = await sayTo("npc_closed_bai", "loc_health", "bai-before-t4");
    expect(baiBefore4).toContain("本轮阶段：引导");
    expect(baiBefore4).toContain("【剧情·你的人物设定】");
    expect(baiBefore4).toContain("【剧情·本轮行为边界】");
    for (const fragment of ["后脑", "一击", "法医说", "证据链已经闭合"]) expect(baiBefore4, `t4 前泄露 ${fragment}`).not.toContain(fragment);
    expect(baiBefore4).toContain("不凭口供定案");
    await verifyTask(f, task("t4"), "p177b-verify-t4");
    const baiAfter4 = await sayTo("npc_closed_bai", "loc_health", "bai-after-t4");
    expect(baiAfter4).toContain("本轮阶段：已交付后追问");
    expect(baiAfter4).toContain("法医说");
    expect(baiAfter4).not.toContain("证据链已经闭合");

    // t5 交付前（引导）：不能提前认配钥匙；交付后按原话答且不泄 t13。
    await advanceTo(f, 4, 4);
    const yanBefore5 = await sayTo("npc_closed_yan", "loc_teaching_1", "yan-before-t5");
    expect(yanBefore5).toContain("本轮阶段：引导");
    expect(yanBefore5).not.toContain("10 月 12 日我确实配过一把闭架库钥匙");
    expect(yanBefore5).not.toContain("我不承认杀人");
    expect(yanBefore5).not.toContain("自卫");
    await verifyTask(f, task("t5"), "p177b-verify-t5");
    const yanAfter5 = await sayTo("npc_closed_yan", "loc_teaching_1", "yan-after-t5");
    expect(yanAfter5).toContain("本轮阶段：已交付后追问");
    expect(yanAfter5).toContain("配过一把闭架库钥匙");
    expect(yanAfter5).not.toContain("自卫");
    expect(yanAfter5).toContain("被问到时先绕开");

    // t11 再次成为目标（已交付 t4）：不预支账本结论、不要求重交旧证据。
    await advanceTo(f, 5, 10);
    const baiBefore11 = await sayTo("npc_closed_bai", "loc_health", "bai-before-t11");
    expect(baiBefore11).toContain("本轮阶段：引导");
    expect(baiBefore11).not.toContain("铁皮盒里的收据和现金对得上");
    expect(baiBefore11).not.toContain("账本最后一笔是 10 月 20 日");
    expect(baiBefore11).not.toContain("门锁划痕");
    expect(baiBefore11).not.toContain("刷卡记录");
    await verifyTask(f, task("t11"), "p177b-verify-t11");
    const baiAfter11 = await sayTo("npc_closed_bai", "loc_health", "bai-after-t11");
    expect(baiAfter11).toContain("账本最后一笔是 10 月 20 日");
    expect(baiAfter11).not.toContain("铜书压上有两个人的指纹");
    expect(baiAfter11).not.toContain("证据链已经闭合");

    // t12 再次成为目标：不预支指纹结论。
    await verifyTask(f, task("t12"), "p177b-verify-t12");
    const baiAfter12 = await sayTo("npc_closed_bai", "loc_health", "bai-after-t12");
    expect(baiAfter12).toContain("铜书压上有两个人的指纹");
    expect(baiAfter12).not.toContain("证据链已经闭合");

    // t13 再次成为目标（已交付 t5）：不预支“自卫”说法；旧账边界仍在。
    await advanceTo(f, 12, 12);
    const yanBefore13 = await sayTo("npc_closed_yan", "loc_teaching_1", "yan-before-t13");
    expect(yanBefore13).toContain("本轮阶段：引导");
    for (const fragment of ["自卫", "铜书压砸我", "我不承认杀人"]) expect(yanBefore13, `t13 前泄露 ${fragment}`).not.toContain(fragment);
    expect(yanBefore13).toContain("被问到时先绕开");
    expect(yanBefore13).not.toContain("旧钥匙机记录");
    await verifyTask(f, task("t13"), "p177b-verify-t13");
    const yanAfter13 = await sayTo("npc_closed_yan", "loc_teaching_1", "yan-after-t13");
    expect(yanAfter13).toContain("自卫");

    // t14 闭合前不预告结论；闭合后权威段给出，旧账边界随 t14 撤除。
    const baiBefore14 = await sayTo("npc_closed_bai", "loc_health", "bai-before-t14");
    expect(baiBefore14).not.toContain("证据链已经闭合");
    await verifyTask(f, task("t14"), "p177b-verify-t14");
    const baiAfter14 = await sayTo("npc_closed_bai", "loc_health", "bai-after-t14");
    expect(baiAfter14).toContain("证据链已经闭合");
    expect(baiAfter14).not.toContain("等物证");
    const after = await f.deps.store.snapshot(f.roomId);
    expect(JSON.stringify(closedStacksKnowledge(after, "npc_closed_yan")!.withheld)).not.toContain("被问到时先绕开");
  } finally {
    f.restore();
    await f.app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}, 180_000);
