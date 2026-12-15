/**
 * G5a-3b：多点步骤的通用中性反馈。
 *
 * 不暴露 A/B/X、点数、概率、内部评分或尚未解锁的证词；只告诉玩家
 * 当前是否推进、该继续问什么或重新确认什么。
 */
import type { StepVerifyFeedback } from "./story-verify-receipt-v3.ts";

export const STEP_REPLAY_FACT = "这次核对已经提交过，进度以存档为准。";

export function stepResultFacts(result: StepVerifyFeedback): string[] {
  switch (result) {
    case "partial":
      return ["有一个方向已经记下了，但这一步还没有核对完；继续追问剩下的方向。"];
    case "unchanged":
      return ["这句话没有推进这一步的核对；可以换个说法，或者问清还没核实的部分。"];
    case "clarify":
      return ["这句话的意思还不够明确，暂时不能记下；请把要核对的事说清楚。"];
    case "conflict":
      return ["这句话和已有的记录对不上；核对没有推进，请先确认事实再问。"];
    case "complete":
      return ["这一步已经核对完成。"];
  }
}
