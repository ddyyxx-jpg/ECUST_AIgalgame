/**
 * v2 回合事实（纯函数）：从真实 SSE 事件流里认出「我这一句的稳定标识」和「谁真的回了我」。
 *
 * 为什么不用正文比较：出站前会按玩家认识范围把未认识 NPC 的真名遮成占位名
 * （见 apps/server/src/view-names.ts），玩家发出去的原文与收到的回显正文可以不同；
 * 同文本还可能是两个回合发的。所以只认稳定标识（utteranceId）与投递关系（to/speaker/target）。
 *
 * 修复目标（P1-1）：只有「本轮目标 NPC 确实回复且玩家实际收到」才自动核对；
 * 目标沉默、审核拦截、投递失败、其他 NPC 发言都不得触发。定向复审后又钉死三条：
 * 1) 没有本轮回显（断流丢了半批）不核对；2) 回显必须是服务端派生的本轮 ID，不认流里别的回合回显；
 * 3) 首个玩家回合 commit 之后同一 SSE 追加的 auto 轮事件不属于本轮，不计入。
 */
import type { ActorId } from "../../../packages/shared/src/contract/types.ts";
import type { ConversationEvent, Delivery } from "../../../packages/shared/src/contract/v2.ts";
import type { UtteranceDraft } from "./conversation-api.ts";
import { deliveryParts } from "./conversation-view.ts";

/** 玩家自己的回显（投递关系 to===玩家 && speaker===玩家），带流内序号。 */
export interface SelfEcho {
  utteranceId: string;
  order: number;
}

/** 玩家实际收到的一条其他角色投递（同一个 utteranceId 在重放里只算一次）。 */
export interface TurnReply {
  utteranceId: string;
  speaker: ActorId;
  /** 投递语义目标：=== 玩家 = 直接回给玩家；undefined = 公开说给在场的人 */
  target?: ActorId;
  /** 本轮流内的事件序号，用来排除「玩家这一句之前」的旧投递 */
  order: number;
}

/** 一个回合的可判定事实。只由真实对话事件推出，不含任何正文匹配。 */
export interface TurnTrace {
  /** 首个 conversation.committed：玩家回合已落库；之后的事件一律不再计入（auto 轮是加映） */
  committed: boolean;
  /** 本轮玩家自己的回显（只保留首个 commit 之前的），按稳定 ID 去重 */
  selfEchoes: SelfEcho[];
  /** 玩家收到的其他角色投递（只保留首个 commit 之前的），按稳定 ID 去重 */
  replies: TurnReply[];
  errors: number;
  events: number;
}

export function initialTurnTrace(): TurnTrace {
  return { committed: false, selfEchoes: [], replies: [], errors: 0, events: 0 };
}

/**
 * 服务端为一次会话回合派生的 utterance id：两个端点都是 `utt_<clientTurnId>`
 * （apps/server/src/routes.ts:741 规范端点、:1028 兼容别名）。
 * App 用它把「本轮回显」钉死，而不是流里出现的任意玩家回显。
 */
export function expectedUtteranceId(clientTurnId: string): string {
  return `utt_${clientTurnId}`;
}

/** 玩家是否真的"听见"了这条投递：至少有一个非 notice 的可见通道（旁听提示不是对方说的话）。 */
function heard(delivery: Delivery): boolean {
  return deliveryParts(delivery).some((part) => part.channel !== "notice");
}

export function reduceTurnTrace(state: TurnTrace, ev: ConversationEvent, selfActorId: ActorId): TurnTrace {
  // 首个 commit 之后（同一条 SSE 里追加的 auto 轮）不属于本轮：既不计回复，也不改 committed。
  if (state.committed) return state;
  const seq = state.events + 1;
  switch (ev.type) {
    case "conversation.committed":
      return { ...state, committed: true, events: seq };
    case "conversation.error":
      return { ...state, errors: state.errors + 1, events: seq };
    case "conversation.utterance": {
      const delivery = ev.delivery;
      if (delivery.to !== selfActorId) return { ...state, events: seq };
      if (delivery.speaker === selfActorId) {
        if (state.selfEchoes.some((echo) => echo.utteranceId === delivery.utteranceId)) return { ...state, events: seq };
        return {
          ...state,
          selfEchoes: [...state.selfEchoes, { utteranceId: delivery.utteranceId, order: seq }],
          events: seq,
        };
      }
      if (!heard(delivery)) return { ...state, events: seq };
      if (state.replies.some((reply) => reply.utteranceId === delivery.utteranceId)) return { ...state, events: seq };
      return {
        ...state,
        replies: [
          ...state.replies,
          {
            utteranceId: delivery.utteranceId,
            speaker: delivery.speaker,
            ...(delivery.target ? { target: delivery.target } : {}),
            order: seq,
          },
        ],
        events: seq,
      };
    }
    default:
      return { ...state, events: seq };
  }
}

export type AutoVerifyReason =
  | "ok"
  | "not-addressed"
  | "no-content"
  | "not-committed"
  | "no-self-echo"
  | "no-reply"
  | "reply-from-other"
  | "reply-not-to-player"
  | "reply-before-self";

export interface AutoVerifyDecision {
  autoVerify: boolean;
  reason: AutoVerifyReason;
  /** 玩家这一句的稳定标识（必须等于服务端派生的本轮 ID） */
  utteranceId?: string;
  /** 目标 NPC 那条回复的稳定标识（便于服务端核对回执诊断） */
  replyUtteranceId?: string;
}

/**
 * 「这一轮该不该自动核对」的唯一判定点。正常发送与断线重试都走它（P1-2）：
 * - 必须是玩家对当前核对对象的定向台词，且有正文；
 * - 必须已 committed（权威落库）；
 * - 必须存在**服务端派生的本轮**回显（`expectedUtteranceId`），且目标 NPC 的回复在它之后；
 * - 回复必须是目标 NPC 发给玩家、玩家可见的投递（公开回复 target 缺省同样算，见 docs/03 §10.41）。
 */
export function decideAutoVerify(
  trace: TurnTrace,
  selfActorId: ActorId,
  draft: UtteranceDraft | undefined,
  expectedId: string,
): AutoVerifyDecision {
  if (!draft || draft.mode !== "addressed" || !draft.target) return { autoVerify: false, reason: "not-addressed" };
  if (!draft.content?.trim()) return { autoVerify: false, reason: "no-content" };
  if (!trace.committed) return { autoVerify: false, reason: "not-committed" };
  const echo = trace.selfEchoes.find((entry) => entry.utteranceId === expectedId);
  if (!echo) return { autoVerify: false, reason: "no-self-echo" };
  if (trace.replies.length === 0) return { autoVerify: false, reason: "no-reply" };
  const fromTarget = trace.replies.filter((reply) => reply.speaker === draft.target);
  if (fromTarget.length === 0) return { autoVerify: false, reason: "reply-from-other" };
  const toPlayer = fromTarget.filter((reply) => reply.target === undefined || reply.target === selfActorId);
  if (toPlayer.length === 0) return { autoVerify: false, reason: "reply-not-to-player" };
  const afterSelf = toPlayer.filter((reply) => reply.order > echo.order);
  if (afterSelf.length === 0) return { autoVerify: false, reason: "reply-before-self" };
  return {
    autoVerify: true,
    reason: "ok",
    utteranceId: echo.utteranceId,
    replyUtteranceId: afterSelf[0]!.utteranceId,
  };
}

/** App 在回合成功结算点调用；ChatPanel 里注册（只有它持有 useInvestigation）。 */
export type AutoVerifyHandler = (draft: UtteranceDraft, requestId: string, utteranceId: string) => void;
