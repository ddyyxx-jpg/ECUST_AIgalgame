/**
 * G3.2b-C1：t3 的私有单点进度。
 *
 * 只存本人已经取得了 A 或 B 中的哪一个，绝不表示证据已展示、NPC 已记住或当前
 * 话题。旧档没有该键按空处理；已有损坏值（例如 "AB"）必须 E_PRECONDITION，
 * 不能当成空继续重判。
 */
import type { Proposal } from "../../../packages/shared/src/contract/types.ts";
import { closedStacks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import { stepJudgeProfile } from "../../../content/story/closed-stacks/closed-stacks-step-judge.ts";

export const T3_POINTS_ATTR = closedStacks.keys.points;

export type T3Point = "A" | "B";
export type T3Points = "" | T3Point;

export type T3PointsRead =
  | { ok: true; points: T3Points }
  | { ok: false; code: "E_PRECONDITION"; message: string };

export function readT3Points(raw: unknown): T3PointsRead {
  if (raw === undefined || raw === null || raw === "") return { ok: true, points: "" };
  if (raw === "A" || raw === "B") return { ok: true, points: raw };
  return {
    ok: false,
    code: "E_PRECONDITION",
    message: "t3 私有进度值损坏，不能继续核对；请刷新或恢复到匹配的数据版本。",
  };
}

export function writeT3PointsProposal(playerId: string, points: T3Points, reason: string): Proposal {
  return {
    op: "attr.set",
    args: { entityId: playerId, key: T3_POINTS_ATTR, value: points },
    by: "story.verify",
    reason,
  };
}

/** G5a：只按可信步骤 profile 的映射返回私有进度键；单次完成步骤没有点键。 */
export function stepPointsAttrFor(stepId: string): string | undefined {
  return stepJudgeProfile(stepId)?.pointsAttr;
}

export function readStepPoints(stepId: string, raw: unknown): T3PointsRead {
  if (stepId === "t3") return readT3Points(raw);
  if (!stepPointsAttrFor(stepId)) return { ok: true, points: "" };
  if (raw === undefined || raw === null || raw === "") return { ok: true, points: "" };
  if (raw === "A" || raw === "B") return { ok: true, points: raw };
  return {
    ok: false,
    code: "E_PRECONDITION",
    message: `${stepId} 私有进度值损坏，不能继续核对；请刷新或恢复到匹配的数据版本。`,
  };
}

export function writeStepPointsProposal(stepId: string, playerId: string, points: T3Points, reason: string): Proposal {
  const key = stepPointsAttrFor(stepId);
  if (stepId === "t3") return writeT3PointsProposal(playerId, points, reason);
  if (!key) throw new Error(`步骤 ${stepId} 没有可写的单点进度`);
  return {
    op: "attr.set",
    args: { entityId: playerId, key, value: points },
    by: "story.verify",
    reason,
  };
}
