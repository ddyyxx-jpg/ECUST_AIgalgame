/**
 * 结局选择 / 二次确认 / 回看的纯状态。
 *
 * 选项只来自服务端 Investigation.endings；这里不保存任何结局文案或标签。
 * 成功后收尾卡优先使用本次响应里的 ending.label/reply；刷新或重进房后
 * 服务端不再返回 ending，只能回看已完成状态与手记里的最后一条记录。
 */
import type { EndingChoice, Investigation, StorySubmit } from "./story-api.ts";

export type StoryEnding = NonNullable<StorySubmit["ending"]>;

/** 一次成功响应带回的结局；step 用来确认它仍属于当前这一步调查。 */
export interface EndingResultRecord extends StoryEnding {
  step: string;
}

export interface EndingCard {
  /** 服务端响应给出时才展示结局名；刷新后拿不到就不补写。 */
  label: string | null;
  reply: string;
  /** true = 正文来自已恢复的服务端记录，而非本次响应的 ending。 */
  restored: boolean;
}

export interface EndingPanelState {
  selected: EndingChoice["id"] | null;
  submitting: boolean;
}

export type EndingPanelAction =
  | { type: "select"; id: EndingChoice["id"] }
  | { type: "cancel" }
  | { type: "confirm" }
  | { type: "settle" };

export const INITIAL_ENDING_PANEL: EndingPanelState = { selected: null, submitting: false };

/**
 * 选择/取消在提交期间锁定；确认只标记 selecting 中的那一个选项进入提交。
 * 失败后 settle 只解除锁，不丢选择，玩家可在原选项上重试或改选/取消。
 */
export function endingPanelReducer(state: EndingPanelState, action: EndingPanelAction): EndingPanelState {
  switch (action.type) {
    case "select":
      return state.submitting ? state : { ...state, selected: action.id };
    case "cancel":
      return state.submitting ? state : { ...state, selected: null };
    case "confirm":
      if (state.submitting || state.selected === null) return state;
      return { ...state, submitting: true };
    case "settle":
      return state.submitting ? { ...state, submitting: false } : state;
    default:
      return state;
  }
}

export function findEndingChoice(
  choices: readonly EndingChoice[],
  id: EndingChoice["id"] | null,
): EndingChoice | null {
  if (id === null) return null;
  return choices.find((choice) => choice.id === id) ?? null;
}

/** 只接受完整字符串字段；坏成功包不拿来当成功卡。 */
export function storyEndingOf(value: unknown): StoryEnding | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const ending = value as Record<string, unknown>;
  if (typeof ending.id !== "string" || typeof ending.label !== "string" || typeof ending.reply !== "string") {
    return undefined;
  }
  if (ending.label.trim() === "" || ending.reply.trim() === "") return undefined;
  return { id: ending.id, label: ending.label, reply: ending.reply };
}

/** 服务端把结局写进手记、清空 current/endings 后，视图即达到完成态。 */
export function reachedEnding(view: Investigation | undefined): view is Investigation {
  if (!view) return false;
  return view.current === null
    && view.endings.length === 0
    && view.total > 0
    && view.completed >= view.total;
}

/**
 * 收尾卡的唯一数据入口：
 * - 本次成功响应仍对应当前 step：用响应里的 label/reply；
 * - 刷新/重进房拿不到响应：只用已完成状态和 journal 末条（已有记录）；
 * - 缺正文且没有已有记录：不展示，前端不补写。
 */
export function resolveEndingCard(
  view: Investigation | undefined,
  result: EndingResultRecord | null,
): EndingCard | null {
  if (!reachedEnding(view)) return null;
  const journalReply = view.journal.at(-1) ?? "";
  const fromResponse = result !== null && result.step === view.step;
  const reply = fromResponse && result.reply.trim() !== "" ? result.reply : journalReply;
  if (reply.trim() === "") return null;
  if (fromResponse && result.label.trim() !== "") {
    return {
      label: result.label,
      reply,
      restored: result.reply.trim() === "" || reply !== result.reply,
    };
  }
  return { label: null, reply, restored: true };
}
