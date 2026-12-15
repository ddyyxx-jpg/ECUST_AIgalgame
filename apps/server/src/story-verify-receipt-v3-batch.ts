/**
 * G5a-3b：v3 多点步骤回执的真实批次校验（按 profile 泛化，不复制 t3 专用服务）。
 *
 * 只读 already-applied EventLog；前序由 firstSeq 之前的权威事件重建。
 * 校验 step/目标、前序点/步骤、结果/反馈、真实属性 from/to、双方核对记忆及
 * 证词/证据合并；任何未知属性、额外记忆或伪造 from 均 fail closed。
 */
import type { Envelope } from "../../../packages/shared/src/contract/types.ts";
import { closedEvidence, closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { mergeIds } from "../../../content/story/closed-stacks/closed-stacks.ts";
import type {
  StepJudgeProfile,
} from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";
import {
  isVerifyCauseForRoom, verifyCausePriorSeq, VERIFY_RECEIPT_ATTR,
} from "./story-verify-receipt.ts";
import type { StepReceiptV3, StepVerifyFeedback, StepVerifyResult } from "./story-verify-receipt-v3.ts";
import { stepPriorBefore, type StepPriorState } from "./story-t3-prior.ts";

type AttrEvent = Envelope & { payload: Record<string, unknown> };

function payloadOf(event: Envelope): Record<string, unknown> | undefined {
  return typeof event.payload === "object" && event.payload !== null && !Array.isArray(event.payload)
    ? event.payload as Record<string, unknown>
    : undefined;
}

function isAttr(event: Envelope): event is AttrEvent {
  return event.type === "attr.changed" && payloadOf(event) !== undefined;
}

function memoryTagged(event: Envelope): { ownerId: string; payload: Record<string, unknown> } | string {
  const body = payloadOf(event);
  if (!body || body.visibility !== "private") return "核对批次含非私有记忆，不能重放。";
  const tags = Array.isArray(body.tags) ? body.tags.filter((tag): tag is string => typeof tag === "string") : [];
  if (!["story", "closed_stacks", "核对"].every((tag) => tags.includes(tag))) {
    return "核对批次含来源不明的记忆写入，不能重放。";
  }
  if (typeof body.ownerId !== "string") return "核对批次记忆缺少所有者，不能重放。";
  return { ownerId: body.ownerId, payload: body };
}

function readRaw(raw: unknown, label: string): { text: string; from: string | null } | string {
  if (raw === undefined || raw === null) return { text: "", from: null };
  if (typeof raw !== "string") return `${label}的前序值损坏，不能重放。`;
  return { text: raw, from: raw };
}

interface AttrSpec {
  label: string;
  key: string;
  entityId: string;
  events: AttrEvent[];
  text: string;
  from: string | null;
  to: string;
}

function validateMergedAttr(spec: AttrSpec): string | undefined {
  if (spec.events.length > 1) return `complete 回执对${spec.label}重复写入，不能重放。`;
  const changed = spec.to !== spec.text;
  if (!changed) {
    return spec.events.length === 0 ? undefined : `complete 回执在${spec.label}无变化时多写，不能重放。`;
  }
  if (spec.events.length !== 1) return `complete 回执缺少${spec.label}的合并写入，不能重放。`;
  const body = spec.events[0]!.payload;
  if (body.entityId !== spec.entityId) return `complete 回执把${spec.label}写给了错误角色，不能重放。`;
  if (body.from !== spec.from) {
    return `complete 回执的${spec.label} from 与前序权威值不一致，不能重放。`;
  }
  if (body.to !== spec.to) {
    return `complete 回执的${spec.label}合并结果不是真实 from + 应得 ID，不能重放。`;
  }
  return undefined;
}

function expectedMemoryText(playerId: string, targetId: string, task: (typeof closedTasks)[number]): {
  player: string; target: string; error?: string;
} {
  const testimony = task.testimony;
  if (!testimony) return { player: "", target: "", error: "complete 回执缺少剧本证词" };
  const evidence = task.requires.map((id) => closedEvidence.get(id)).filter(
    (entry): entry is NonNullable<typeof entry> => entry !== undefined,
  );
  if (evidence.length !== task.requires.length) {
    return { player: "", target: "", error: "complete 回执的剧本证据数据缺失" };
  }
  const names = evidence.map((entry) => entry.name).join("、");
  return {
    player: task.reveal.slice(0, 480).trim(),
    target: `对方向你出示了${names}，并核对了案情。你承认：${testimony.text}`.slice(0, 480).trim(),
  };
}

export interface StepV3BatchExpectation {
  playerId: string;
  step: string;
  target?: string;
}

export function validateStepReceiptV3Batch(
  others: readonly Envelope[],
  expectation: StepV3BatchExpectation,
  receipt: StepReceiptV3,
  prior: StepPriorState,
  profile: StepJudgeProfile,
): string | undefined {
  if (profile.receiptKind !== "v3") return "该步骤不使用 v3 回执。";
  if (receipt.step !== profile.stepId || receipt.target !== profile.targetId ||
      expectation.step !== profile.stepId || expectation.target !== profile.targetId) {
    return "v3 回执不属于当前步骤或剧本指定目标。";
  }
  if (!profile.pointsAttr) return "步骤缺少私有进度键映射。";
  const task = closedTasks.find((entry) => entry.id === profile.stepId);
  if (!task || task.doneOnTalk !== profile.targetId) return "剧本缺少当前步骤的对质目标，不能重放。";
  const next = closedTasks[closedTasks.findIndex((entry) => entry.id === profile.stepId) + 1];
  const playerId = expectation.playerId;
  const targetId = profile.targetId;
  const points: AttrEvent[] = [];
  const steps: AttrEvent[] = [];
  const playerEvidence: AttrEvent[] = [];
  const targetKnown: AttrEvent[] = [];
  const targetTestimony: AttrEvent[] = [];
  const memories: Envelope[] = [];
  for (const event of others) {
    if (event.type === "memory.written") {
      memories.push(event);
      continue;
    }
    if (!isAttr(event)) return "核对批次含无关事件，不能重放。";
    const body = event.payload;
    if (typeof body.key !== "string" || typeof body.entityId !== "string") {
      return "核对批次含无法校验的属性写入，不能重放。";
    }
    if (body.key === profile.pointsAttr) points.push(event);
    else if (body.key === "story_step") steps.push(event);
    else if (body.key === "story_evidence") playerEvidence.push(event);
    else if (body.key === "story_known_evidence") targetKnown.push(event);
    else if (body.key === "story_testimony") targetTestimony.push(event);
    else return "核对批次含无关属性写入，不能重放。";
  }
  if (prior.step !== profile.stepId) return "complete 回执的前序步骤不是当前步骤，不能重放。";
  if (receipt.p !== prior.points) return "v3 回执的前序基点与权威前序不一致，不能重放。";

  if (receipt.r === "unchanged" || receipt.r === "clarify" || receipt.r === "conflict") {
    return others.length === 0 && receipt.a.length === 0 ? undefined : "保留原点的回执批次不能夹带写入，不能重放。";
  }
  if (receipt.r === "partial") {
    if (!profile.supportsPartial) return "当前步骤不支持部分推进。";
    if (prior.points !== "") return "partial 回执的前序点必须为空，不能重放。";
    if (receipt.a.length !== 1) return "partial 回执必须恰好新增一个点，不能重放。";
    const added = receipt.a[0]!;
    if (!profile.requiredPoints.includes(added as "A" | "B")) return "partial 回执新增点不在本步骤要求内。";
    if (points.length !== 1 || steps.length > 0 || memories.length > 0 ||
        playerEvidence.length > 0 || targetKnown.length > 0 || targetTestimony.length > 0) {
      return "partial 回执批次只能写本人一个点，不能重放。";
    }
    const body = points[0]!.payload;
    if (body.entityId !== playerId || body.from !== prior.pointsFrom || body.to !== added) {
      return "partial 回执必须从本人空进度取得该点，不能重放。";
    }
    return undefined;
  }
  if (receipt.r !== "complete") return "未知的核对结果，不能重放。";
  const expectedAdded = profile.requiredPoints
    .filter((point) => !prior.points.includes(point))
    .sort();
  if (receipt.a.join(",") !== expectedAdded.join(",")) {
    return "complete 回执新增点与前序进度不一致，不能重放。";
  }
  if (steps.length !== 1) return "complete 回执必须且只能推进一次步骤，不能重放。";
  const stepBody = steps[0]!.payload;
  if (!next || stepBody.entityId !== playerId || stepBody.from !== prior.step || stepBody.to !== next.id) {
    return "complete 回执的步骤推进不一致，不能重放。";
  }
  if (prior.points === "") {
    if (points.length !== 0) return "complete 回执在原空进度上不能写清点事件，不能重放。";
  } else {
    if (points.length !== 1) return "complete 回执没有按前序点清空，不能重放。";
    const pointBody = points[0]!.payload;
    if (pointBody.entityId !== playerId || pointBody.from !== prior.pointsFrom || pointBody.to !== "") {
      return "complete 回执只能清空本人已有的点，不能重放。";
    }
  }
  const playerRaw = readRaw(prior.playerEvidence, "本人证据");
  if (typeof playerRaw === "string") return playerRaw;
  const knownRaw = readRaw(prior.targetKnownEvidence, "目标已见证据");
  if (typeof knownRaw === "string") return knownRaw;
  const testimonyRaw = readRaw(prior.targetTestimony, "目标证词");
  if (typeof testimonyRaw === "string") return testimonyRaw;
  const testimonyId = task.testimony?.id;
  const specs: AttrSpec[] = [
    {
      label: "本人证据", key: "story_evidence", entityId: playerId,
      events: playerEvidence, text: playerRaw.text, from: playerRaw.from,
      to: mergeIds(playerRaw.text, task.yield),
    },
    {
      label: "目标已见证据", key: "story_known_evidence", entityId: targetId,
      events: targetKnown, text: knownRaw.text, from: knownRaw.from,
      to: mergeIds(knownRaw.text, task.requires),
    },
    {
      label: "目标证词", key: "story_testimony", entityId: targetId,
      events: targetTestimony, text: testimonyRaw.text, from: testimonyRaw.from,
      to: testimonyId ? mergeIds(testimonyRaw.text, [testimonyId]) : testimonyRaw.text,
    },
  ];
  for (const spec of specs) {
    const message = validateMergedAttr(spec);
    if (message) return message;
  }
  const expected = expectedMemoryText(playerId, targetId, task);
  if (expected.error) return expected.error;
  let playerMemories = 0;
  let targetMemories = 0;
  for (const entry of memories) {
    const tagged = memoryTagged(entry);
    if (typeof tagged === "string") return tagged;
    const { ownerId, payload } = tagged;
    if (ownerId === playerId) {
      playerMemories += 1;
      if (payload.content !== expected.player) return "complete 回执的玩家核对记忆内容不一致，不能重放。";
      const about = Array.isArray(payload.about) ? payload.about : [];
      if (about.length !== 1 || about[0] !== targetId) return "complete 回执的玩家核对记忆 about 不正确。";
    } else if (ownerId === targetId) {
      targetMemories += 1;
      if (payload.content !== expected.target) return "complete 回执的目标核对记忆内容不一致，不能重放。";
      const about = Array.isArray(payload.about) ? payload.about : [];
      if (about.length !== 1 || about[0] !== playerId) return "complete 回执的目标核对记忆 about 不正确。";
    } else {
      return "complete 回执把记忆写给了无关角色，不能重放。";
    }
  }
  if (playerMemories !== 1 || targetMemories !== 1) {
    return "complete 回执必须给本人和目标各写一条核对记忆，不能重放。";
  }
  return undefined;
}

export interface StepV3BatchShape {
  roomId: string;
  actorId: string;
  playerId: string;
  step: string;
  target?: string;
}

export type StepV3BatchInspection =
  | { ok: true; result: StepVerifyResult; feedback: StepVerifyFeedback }
  | { ok: false; message: string };

export function inspectStepReceiptV3BatchEvent(
  events: readonly Envelope[],
  event: Envelope,
  receipt: StepReceiptV3,
  shape: StepV3BatchShape,
  profile: StepJudgeProfile,
): StepV3BatchInspection {
  if (profile.receiptKind !== "v3") return { ok: false, message: "该步骤不使用 v3 回执。" };
  if (shape.step !== profile.stepId || shape.target !== profile.targetId ||
      receipt.step !== profile.stepId || receipt.target !== profile.targetId) {
    return { ok: false, message: "v3 回执不属于当前步骤或剧本指定目标，不能重放。" };
  }
  if (event.roomId !== shape.roomId || event.actorId !== shape.actorId) {
    return { ok: false, message: "核对回执不属于当前房间或角色，不能重放。" };
  }
  if (!isVerifyCauseForRoom(event.causedBy, shape.roomId)) {
    return { ok: false, message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const priorSeq = verifyCausePriorSeq(event.causedBy, shape.roomId);
  if (priorSeq === undefined) {
    return { ok: false, message: "核对回执的 cause 不是合法核对批次，不能重放。" };
  }
  const same = events.filter((entry) => entry.causedBy === event.causedBy)
    .sort((left, right) => left.seq - right.seq);
  const firstSeq = same[0]?.seq;
  const lastSeq = same[same.length - 1]?.seq;
  if (firstSeq === undefined || lastSeq === undefined) {
    return { ok: false, message: "核对回执批次为空，不能重放。" };
  }
  if (firstSeq !== priorSeq + 1) return { ok: false, message: "核对回执批次的前序号不一致，不能重放。" };
  if (!same.every((entry, index) => entry.seq === firstSeq + index)) {
    return { ok: false, message: "核对回执批次的 seq 不连续，不能重放。" };
  }
  const bySeq = new Map<number, Envelope>();
  for (const entry of events) bySeq.set(entry.seq, entry);
  if (bySeq.size !== events.length) return { ok: false, message: "核对回执事件日志存在重复 seq，不能重放。" };
  for (let seq = firstSeq; seq <= lastSeq; seq += 1) {
    if (bySeq.get(seq)?.causedBy !== event.causedBy) {
      return { ok: false, message: "核对回执批次被其他事件打断，不能重放。" };
    }
  }
  if (!same.every((entry) => entry.roomId === shape.roomId && entry.actorId === shape.actorId)) {
    return { ok: false, message: "核对回执批次跨房间或跨发起者，不能重放。" };
  }
  const receiptEntries = same.filter((entry) => {
    if (entry.type !== "attr.changed") return false;
    const body = payloadOf(entry);
    return body?.entityId === shape.playerId && body.key === VERIFY_RECEIPT_ATTR;
  });
  if (receiptEntries.length !== 1 || receiptEntries[0] !== event || same[same.length - 1] !== event) {
    return { ok: false, message: "核对回执必须唯一且为本批末条，不能重放。" };
  }
  const payload = payloadOf(event);
  if (!payload || payload.entityId !== shape.playerId || payload.key !== VERIFY_RECEIPT_ATTR ||
      typeof payload.to !== "string") {
    return { ok: false, message: "核对回执事件形状异常，不能重放。" };
  }
  const prior = stepPriorBefore(events, shape.roomId, shape.playerId, firstSeq, profile);
  if (!prior.ok) return { ok: false, message: prior.message };
  const message = validateStepReceiptV3Batch(
    same.filter((entry) => entry !== event), shape, receipt, prior.state, profile,
  );
  if (message) return { ok: false, message };
  return { ok: true, result: receipt.r, feedback: receipt.fb };
}
