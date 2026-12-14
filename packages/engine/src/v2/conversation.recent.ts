/**
 * B1 后半：NPC 近期对话的兜底恢复（会话快照写失败 / 落后 / 缺失时）。
 *
 * 只从**已提交事件** `delivery.recorded` 重建：Arbiter 与提案同批落库的「已审核、按收件者裁剪」
 * 投递结果（私语正文只到收件人、旁听只有 action/notice），不读提案/模型原文；旧档无记录返回空。
 *
 * 会话边界按 **seq 时间线**：从最新一条投递记录（锚点）倒扫，遇到别的 sessionId、
 * 同 turn 重复（turn 重用）、跳号/回跳即停。Arbiter 每次提交只有一条 delivery.recorded，
 * 同轮分片在该事件自己的 deliveries 数组里——重复 turn 的不同 seq 不能当成同一提交。
 * 先分段、再按轮归并，不跨段合并；逐窗倒扫，不累计 unshift、不反复解析整段。
 */
import type { Delivery, Envelope, Id, RoomId } from "../../../shared/src/index.ts";
import type { EventLog } from "../store.ts";

export interface RecoveredRound {
  turn: number;
  deliveries: Delivery[];
}

/** 与 conversation.step.ts 的 MAX_RECENT_ROUNDS 一致：每位收件者最近 6 轮 */
export const RECENT_ROUNDS = 6;
/** 单窗事件数（不重叠）；稀疏日志会一直退到 seq=1，没有硬截断 */
const READ_WINDOW = 400;

interface RecordedDelivery {
  seq: number;
  sessionId: Id;
  turn: number;
  deliveries: Delivery[];
}

function parseRecord(env: Envelope): RecordedDelivery | undefined {
  if (env.type !== "delivery.recorded") return undefined;
  const payload = env.payload as { sessionId?: unknown; turn?: unknown; deliveries?: unknown };
  if (typeof payload.sessionId !== "string" || typeof payload.turn !== "number" || !Array.isArray(payload.deliveries)) return undefined;
  return { seq: env.seq, sessionId: payload.sessionId, turn: payload.turn, deliveries: payload.deliveries as Delivery[] };
}

function roundsFrom(byTurn: Map<number, Delivery[]>): RecoveredRound[] {
  return [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([turn, deliveries]) => ({ turn, deliveries }));
}

/**
 * 取「最新一段会话」：先找锚点（最后一条匹配 sessionId 的投递记录），再按 seq 倒扫，
 * 只收「同一 sessionId 且轮次严格 -1」的前一条；同轮重复/跳号/别的会话即停。
 */
export function latestSessionSegment(events: readonly Envelope[], sessionId?: Id): RecoveredRound[] {
  const records: RecordedDelivery[] = [];
  for (const env of events) {
    const rec = parseRecord(env);
    if (rec) records.push(rec);
  }
  let anchorIdx = -1;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    if (sessionId === undefined || records[i]!.sessionId === sessionId) { anchorIdx = i; break; }
  }
  if (anchorIdx < 0) return [];
  const session = records[anchorIdx]!.sessionId;
  const byTurn = new Map<number, Delivery[]>();
  let expected = records[anchorIdx]!.turn;
  for (let i = anchorIdx; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (i !== anchorIdx) {
      if (rec.sessionId !== session) break;
      if (rec.turn !== expected - 1) break; // 同轮重用 / 跳号 / 回跳 → 段结束
      expected = rec.turn;
    }
    byTurn.set(rec.turn, rec.deliveries);
    if (rec.turn === 1) break;
  }
  return roundsFrom(byTurn);
}

/**
 * 从日志尾逐窗倒扫：锚点后按 seq 倒序收同一段，凑够 6 轮或到段起点/日志起点为止。
 * 每窗用 `eventsBetween` 的高效区间读取（seq 连续时按下标切片），不在每窗对全量日志 filter；
 * 只保留需要的轮次记录，不累计 unshift 全部事件、不反复解析整段。
 */
export async function readRecentRounds(
  store: EventLog,
  roomId: RoomId,
  opts: { sessionId?: Id } = {},
): Promise<RecoveredRound[]> {
  const lastSeq = await store.load(roomId);
  const byTurn = new Map<number, Delivery[]>();
  let session: Id | undefined;
  let expected: number | undefined;
  let count = 0;
  let done = false;
  let cursorEnd = lastSeq; // 含
  while (!done && cursorEnd >= 1) {
    const from = Math.max(1, cursorEnd - READ_WINDOW + 1);
    const chunk = store.eventsBetween(roomId, from, cursorEnd + 1);
    for (let i = chunk.length - 1; i >= 0; i -= 1) {
      const rec = parseRecord(chunk[i]!);
      if (!rec) continue;
      if (session === undefined) {
        // 还没锚点：指定会话时跳过别会话的记录，直到找到最后一条匹配
        if (opts.sessionId !== undefined && rec.sessionId !== opts.sessionId) continue;
        session = rec.sessionId;
        expected = rec.turn;
        byTurn.set(rec.turn, rec.deliveries);
        count = 1;
        if (rec.turn === 1) { done = true; break; }
        continue;
      }
      if (rec.sessionId !== session) { done = true; break; }
      if (rec.turn !== expected! - 1) { done = true; break; }
      expected = rec.turn;
      byTurn.set(rec.turn, rec.deliveries);
      count += 1;
      if (rec.turn === 1 || count >= RECENT_ROUNDS) { done = true; break; }
    }
    if (done) break;
    cursorEnd = from - 1;
  }
  return roundsFrom(byTurn).slice(-RECENT_ROUNDS);
}
