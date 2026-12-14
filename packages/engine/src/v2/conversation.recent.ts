/**
 * B1 后半：NPC 近期对话的兜底恢复（会话快照写失败 / 落后 / 缺失时）。
 *
 * 会话快照是进程内投影（phase/turn/recent），提交成功而快照写失败、或快照落后、或整份丢失时，
 * `recentBySession` 会缺上下文，NPC 下一轮提示词里就看不到刚发生过的对话。
 * 这里只从**已提交事件** `delivery.recorded` 重建：那是 Arbiter 与提案同批落库的
 * 「已审核、已按收件者裁剪」的投递结果（含私语只给收件人、旁听只有 action 的可见范围），
 * 不读提案、不读模型原文、不用全知视角；旧档没有这类事件时返回空，绝不臆造。
 *
 * 会话边界：同一 sessionId 内按 turn 连续回溯，遇到 turn=1 或断号即停，
 * 防止快照丢失后 sessionId/turn 重用把上一段会话混进来。
 */
import type { Delivery, Envelope, Id, RoomId } from "../../../shared/src/index.ts";
import type { EventLog } from "../store.ts";

export interface RecoveredRound {
  turn: number;
  deliveries: Delivery[];
}

/** 与 conversation.step.ts 的 MAX_RECENT_ROUNDS 一致：每位收件者最近 6 轮 */
export const RECENT_ROUNDS = 6;
/** 单次向日志尾回看的事件窗口；只读 8 窗，避免每轮全表扫描 */
const READ_WINDOW = 400;
const READ_WINDOWS_MAX = 8;

function roundsOf(events: readonly Envelope[], sessionId?: Id): RecoveredRound[] {
  const byTurn = new Map<number, Delivery[]>();
  for (const env of events) {
    if (env.type !== "delivery.recorded") continue;
    const payload = env.payload as { sessionId?: unknown; turn?: unknown; deliveries?: unknown };
    if (typeof payload.sessionId !== "string" || typeof payload.turn !== "number" || !Array.isArray(payload.deliveries)) continue;
    if (sessionId !== undefined && payload.sessionId !== sessionId) continue;
    const list = byTurn.get(payload.turn) ?? [];
    list.push(...(payload.deliveries as Delivery[]));
    byTurn.set(payload.turn, list);
  }
  return [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([turn, deliveries]) => ({ turn, deliveries }));
}

/**
 * 取「最新一段连续会话」：从最新 turn 往回按 -1 连续，遇到 turn=1 或断号即停。
 * 快照丢失后 sessionId 可能被重用，靠连续轮次把旧会话挡在外面。
 */
export function latestContiguousRounds(events: readonly Envelope[], sessionId?: Id): RecoveredRound[] {
  const all = roundsOf(events, sessionId);
  const out: RecoveredRound[] = [];
  let expected: number | undefined;
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const round = all[i]!;
    if (expected !== undefined && round.turn !== expected) break;
    out.unshift(round);
    if (round.turn === 1) break;
    expected = round.turn - 1;
  }
  return out;
}

function roundsForSession(events: readonly Envelope[], sessionId?: Id): RecoveredRound[] {
  return latestContiguousRounds(events, sessionId);
}

/**
 * 从日志尾部按**不重叠**窗口回看最近投递记录，凑够 6 轮或到日志起点即停。
 * `store.events` 内部是全量过滤，所以调用方只在「重启后的首次请求」调一次（flag 去重），
 * 不放在每轮对话里。
 */
export async function readRecentRounds(
  store: EventLog,
  roomId: RoomId,
  opts: { sessionId?: Id } = {},
): Promise<RecoveredRound[]> {
  const lastSeq = await store.load(roomId);
  const collected: Envelope[] = [];
  let cursorEnd = lastSeq;
  for (let i = 0; i < READ_WINDOWS_MAX && cursorEnd >= 1; i += 1) {
    const from = Math.max(1, cursorEnd - READ_WINDOW + 1);
    const chunk = await store.events(roomId, from, cursorEnd - from + 1);
    collected.unshift(...chunk);
    const rounds = roundsForSession(collected, opts.sessionId);
    if (rounds.length >= RECENT_ROUNDS || (rounds.length > 0 && rounds[0]!.turn === 1)) return rounds;
    cursorEnd = from - 1;
  }
  return roundsForSession(collected, opts.sessionId);
}
