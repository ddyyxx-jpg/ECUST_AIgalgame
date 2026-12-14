/**
 * B1 后半：NPC 近期对话的兜底恢复（会话快照写失败 / 落后 / 缺失时）。
 *
 * 会话快照是进程内投影（phase/turn/recent），提交成功而快照写失败、或快照落后、或整份丢失时，
 * `recentBySession` 会缺上下文，NPC 下一轮提示词里就看不到刚发生过的对话。
 * 这里只从**已提交事件** `delivery.recorded` 重建：那是 Arbiter 与提案同批落库的
 * 「已审核、已按收件者裁剪」的投递结果（含私语只给收件人、旁听只有 action 的可见范围），
 * 不读提案、不读模型原文、不用全知视角；旧档没有这类事件时返回空，绝不臆造。
 *
 * 会话边界按**事件 seq 时间线**认定：从最新一条投递记录往前，同 sessionId 且轮次连续
 * （同轮多事件 / 轮次逐步 -1）才算同一段；遇到别的 sessionId 或轮次回跳/断号即止。
 * 不能先按 turn 全局分组——那会把不同时间段里重复出现的 turn 混成同一轮。
 */
import type { Delivery, Envelope, Id, RoomId } from "../../../shared/src/index.ts";
import type { EventLog } from "../store.ts";

export interface RecoveredRound {
  turn: number;
  deliveries: Delivery[];
}

/** 与 conversation.step.ts 的 MAX_RECENT_ROUNDS 一致：每位收件者最近 6 轮 */
export const RECENT_ROUNDS = 6;
/** 尾部回溯的事件窗口（不重叠）；稀疏日志会一直退到日志起点，没有硬截断 */
const READ_WINDOW = 400;

interface RecordedDelivery {
  seq: number;
  sessionId: Id;
  turn: number;
  deliveries: Delivery[];
}

function parseRecords(events: readonly Envelope[]): RecordedDelivery[] {
  const out: RecordedDelivery[] = [];
  for (const env of events) {
    if (env.type !== "delivery.recorded") continue;
    const payload = env.payload as { sessionId?: unknown; turn?: unknown; deliveries?: unknown };
    if (typeof payload.sessionId !== "string" || typeof payload.turn !== "number" || !Array.isArray(payload.deliveries)) continue;
    out.push({ seq: env.seq, sessionId: payload.sessionId, turn: payload.turn, deliveries: payload.deliveries as Delivery[] });
  }
  return out;
}

/**
 * 取「最新一段会话」的轮次：以最后一条（可选：属于指定 sessionId 的）投递记录为基准，
 * 沿 seq 往前收同 sessionId、轮次连续的记录；先分段、再按轮归并，绝不跨段合并。
 */
export function latestSessionSegment(events: readonly Envelope[], sessionId?: Id): RecoveredRound[] {
  const all = parseRecords(events);
  const matches = sessionId === undefined ? all : all.filter((r) => r.sessionId === sessionId);
  if (!matches.length) return [];
  const collected: RecordedDelivery[] = [];
  const segSession = matches[matches.length - 1]!.sessionId;
  let minTurn = Number.POSITIVE_INFINITY;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const record = matches[i]!;
    if (record.sessionId !== segSession) break; // 换会话段了
    if (minTurn !== Number.POSITIVE_INFINITY) {
      if (record.turn > minTurn) break; // 轮次回跳（旧会话/重号）→ 段结束
      if (record.turn < minTurn - 1) break; // 断号 → 段结束
    }
    collected.unshift(record);
    minTurn = Math.min(minTurn, record.turn);
  }
  const byTurn = new Map<number, Delivery[]>();
  for (const record of collected) {
    const list = byTurn.get(record.turn) ?? [];
    list.push(...record.deliveries);
    byTurn.set(record.turn, list);
  }
  return [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([turn, deliveries]) => ({ turn, deliveries }));
}

/**
 * 从日志尾部按**不重叠**窗口回看最近投递记录：凑够 6 轮或到达日志起点才停（无硬截断）。
 * 稀疏日志会退到 seq=1；每窗走 `eventsBetween` 的高效区间读取（seq 连续时按下标切片），
 * 不再每窗对整个日志 filter。调用方只在「重启后的首次请求」调用一次（flag 去重），不放在每轮。
 */
export async function readRecentRounds(
  store: EventLog,
  roomId: RoomId,
  opts: { sessionId?: Id } = {},
): Promise<RecoveredRound[]> {
  const lastSeq = await store.load(roomId);
  const collected: Envelope[] = [];
  let cursorEnd = lastSeq; // 含
  while (cursorEnd >= 1) {
    const from = Math.max(1, cursorEnd - READ_WINDOW + 1);
    const chunk = store.eventsBetween(roomId, from, cursorEnd + 1);
    collected.unshift(...chunk);
    const segment = latestSessionSegment(collected, opts.sessionId);
    if (segment.length >= RECENT_ROUNDS) return segment.slice(-RECENT_ROUNDS);
    if (segment.length > 0 && segment[0]!.turn === 1) return segment; // 已到该段起点
    cursorEnd = from - 1;
  }
  return latestSessionSegment(collected, opts.sessionId).slice(-RECENT_ROUNDS);
}
