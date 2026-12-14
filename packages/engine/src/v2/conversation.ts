/**
 * 群聊会话宿主（dev/v2）：与 v1 DialogueHost 并列的新入口，不改 v1 任何签名。
 * 只做会话生命周期、幂等、落盘重试与房间级串行化；单轮结算在 conversation.step.ts。
 * 世界状态的所有变更仍只有一条路（I1）；本文件不碰 store.append、不碰文件。
 */
import type {
  ConversationEvent,
  ConversationSessionV2,
  ConversationSpecV2,
  ConversationTurnInput,
  ConversationTurnV2,
  Id,
  RoomId,
  UtteranceModeDef,
  ConversationPolicy,
  Registry,
  Delivery,
  NpcOutcome,
  MemoryRecord,
  WorldState,
} from "../../../shared/src/index.ts";
import type { EventLog } from "../store.ts";
import { isRoomSyncFault } from "../store-write.ts";
import type { ArbiterApplyResult, DefaultArbiter } from "../arbiter.ts";
import type { EventSourcedMemory } from "../memory.ts";
import { conversationSnapshotSchema, readCommittedRound, type ConversationSnapshot, type RestoreResult } from "./conversation-snapshot.ts";
import type { SceneManager } from "./scene.ts";
import type { NpcAgent } from "./npc-agent.ts";
import type { ConversationAudit } from "./audit.ts";
import { StoreFlushError, displayTurn, rememberRecent, roundOffsetOf, setRoundOffset, snapshotRecent, runStep, type StoreRetry } from "./conversation.step.ts";
import { readRecentRounds } from "./conversation.recent.ts";

export interface ConversationDeps {
  store: EventLog;
  arbiter: DefaultArbiter;
  registry: Registry;
  memory: EventSourcedMemory;
  includeMemory?: (state: Readonly<WorldState>, record: Readonly<MemoryRecord>) => boolean;
  modes: Map<string, UtteranceModeDef>;
  policy: ConversationPolicy;
  scene: SceneManager;
  npc: NpcAgent;
  audit: ConversationAudit;
  /**
   * 可选：玩家每回合消耗的行动点（与 v1 `TurnActionPolicy` 同源；缺省不扣点）。
   * 传函数时按当前房间状态解析，供剧本/房间能力关闭行动点。
   */
  actionPolicy?: { attrKey: string; costPerTurn: number } | ((state: WorldState) => { attrKey: string; costPerTurn: number } | undefined);
  /** dev/v2 可选：与 GossipHost 共用的发言/调用预算 */
  budget?: import("./talk-budget.ts").TalkBudget;
  wakeOnMultiTarget?: boolean;
  wakeOnLocationChange?: boolean;
  now?: () => number;
}

interface PendingFlush {
  roomId: RoomId;
  s: ConversationSessionV2;
  applied: ArbiterApplyResult;
  out: ConversationEvent[];
  /** 本轮已审核的投递；只有重放提交成功才进入下一轮上下文 */
  fresh: Delivery[];
  /** 仅 arbiter 写盘失败时存在：提案从未落库，要用同一 cause/expectedSeq 重新裁决 */
  retry?: StoreRetry;
  /** flush 失败前的 lastLocId；仅当期间未被别的回合推进时才用当前快照前移 */
  beforeLocId?: string;
  /** 失败回合的 NPC 决策结果；重放提交时原样带回，避免 outcomes 丢失（审阅 P2） */
  outcomes: NpcOutcome[];
  /** 失败的是玩家沉默期的 auto 回合：重试成功后要补记 autoRounds */
  auto?: boolean;
}

const MAX_SEEN = 256;
const MAX_SESSIONS = 256;
const MAX_PENDING = 256;

export class ConversationHostV2 implements ConversationTurnV2 {
  private readonly sessions = new Map<Id, ConversationSessionV2>();
  private readonly seen = new Map<string, ConversationEvent[]>();
  private readonly pendingFlush = new Map<string, PendingFlush>();
  /** 房间级串行：LLM 等待期间不能让第二个 run 用同一份 seq 提交（PR#51 二审 F） */
  private readonly chains = new Map<RoomId, Promise<void>>();
  private nextId = 0;
  /**
   * B1：会话快照写失败/落后/缺失时，重启后首次请求从已提交 delivery.recorded 补近期上下文。
   * - recentCheck：从快照恢复出来的会话（首次请求时核对日志是否有更新轮次）
   * - openRecovery：启动时快照缺失/损坏的房间（首次打开的新会话要沿用上一段近期对话）
   * 每项只消费一次，保证不每轮扫日志。
   */
  private readonly recentCheck = new Set<Id>();
  private readonly openRecovery = new Set<RoomId>();

  constructor(private readonly deps: ConversationDeps) {}

  /** 仅用于测试/观测：缓存条数（全部有界） */
  get idempotencySize(): number {
    return this.seen.size;
  }

  async open(spec: ConversationSpecV2): Promise<ConversationSessionV2> {
    const state = await this.deps.store.snapshot(spec.roomId);
    const locId = state.room.scene.locId;
    const session: ConversationSessionV2 = {
      id: `conv_${++this.nextId}`,
      roomId: spec.roomId,
      participants: [...spec.participants],
      phase: "speaking",
      turn: 0,
      maxTurns: spec.maxTurns ?? this.deps.policy.maxTurns,
      status: "open",
      queue: [],
      injected: [],
      sceneBeats: [],
      lastLocId: locId,
      npcSpeechStreak: 0,
      visibility: spec.visibility ?? "scene",
    };
    this.sessions.set(session.id, session);
    this.trimSessions();
    session.sceneBeats.push(
      await this.deps.scene.open(
        session.id,
        spec.roomId,
        { ...(locId ? { locId } : {}), ...(locId && state.entities[locId]?.name ? { locName: state.entities[locId]!.name } : {}) },
        spec.participants,
      ),
    );
    return session;
  }

  get(sessionId: Id): ConversationSessionV2 | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * #104：主动关闭会话（路由层淘汰 room→sessionId 映射时调用）。
   * 标记 closed 并回收该会话的幂等缓存；pendingFlush 代表尚未落盘的提交，保留以免丢数据。
   */
  close(sessionId: Id): boolean {
    const s = this.sessions.get(sessionId);
    if (!s) return false;
    s.status = "closed";
    for (const [key, events] of this.seen) {
      if (events.some((e) => "sessionId" in e && e.sessionId === sessionId)) this.seen.delete(key);
    }
    return true;
  }

  /** 重启后"继续同房间群聊"：取该房间最后一个仍 open 的会话 */
  getByRoom(roomId: RoomId): ConversationSessionV2 | undefined {
    let found: ConversationSessionV2 | undefined;
    for (const s of this.sessions.values()) if (s.roomId === roomId && s.status === "open") found = s;
    return found;
  }

  /**
   * #123 P1-1：从幂等 key 里取出 sessionId。key 形如 JSON.stringify([sessionId, actorId, clientTurnId])，
   * 只在本 host 内部写入；解析失败即跳过，不让坏 key 影响导出/恢复。
   */
  private seenSessionId(key: string): string | undefined {
    try {
      const parsed: unknown = JSON.parse(key);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0];
    } catch {
      // 非本 host 写入的 key，忽略
    }
    return undefined;
  }

  /** 导出会话快照（深拷贝，不写文件；落盘由调用方负责，见 conversation-snapshot.ts） */
  exportSessions(roomId?: RoomId): ConversationSnapshot {
    const sessions = [...this.sessions.values()]
      .filter((s) => !roomId || s.roomId === roomId)
      .map((s) => ({ ...structuredClone(s), recent: snapshotRecent(s), roundOffset: roundOffsetOf(s) }));
    // #123 P1-1：幂等缓存与会话一起持久化，否则重启后同 clientTurnId 会生成新回合且不计费。
    // 按房间导出时只带该房间会话的 key，避免跨房串缓存。
    const exportedIds = new Set(sessions.map((s) => s.id));
    const seen = [...this.seen.entries()]
      .filter(([key]) => {
        const sid = this.seenSessionId(key);
        return sid !== undefined && exportedIds.has(sid);
      })
      .map(([key, events]) => ({ key, events: events.map((e) => structuredClone(e)) }));
    return { version: 1, savedAt: this.deps.now?.() ?? Date.now(), sessions, seen };
  }

  /**
   * 导入快照（重启恢复）。坏档/版本不符 → 降级：目标房间的会话 closed，调用方须 open() 新会话。
   * 同 id 已存在则跳过（重复导入幂等）；turn 达上限的会话强制 closed。
   * #106：显式校验快照里的 session.roomId 与当前房间一致——不一致直接跳过并计入 degraded，
   * 防止把别的房间的会话挂进当前 host（若 snapshot 文件被串房间写入时 fail-closed）。
   * #123 P1-5：坏档只影响传入的 roomId，绝不连带关掉其他房间已恢复的 open 会话。
   * #123 P1-1：快照里的幂等缓存随会话一并恢复，保证重启后同 clientTurnId 真重放。
   */
  restoreSessions(raw: unknown, roomId?: RoomId): RestoreResult {
    const parsed = conversationSnapshotSchema.safeParse(raw);
    if (!parsed.success) {
      for (const s of this.sessions.values()) {
        if (!roomId || s.roomId === roomId) s.status = "closed";
      }
      return { restored: 0, degraded: true, sessions: [], reason: "invalid" };
    }
    const restored: string[] = [];
    const legacy = new Set<Id>();
    let mismatched = false;
    for (const { recent, roundOffset, ...s } of parsed.data.sessions) {
      // 显式校验：传入 roomId 时，会话的 roomId 必须与之完全一致，否则视为错档（#106）
      if (roomId && s.roomId !== roomId) { mismatched = true; continue; }
      if (this.sessions.has(s.id)) continue;
      if (s.turn >= s.maxTurns) s.status = "closed";
      this.sessions.set(s.id, s);
      setRoundOffset(s, roundOffset ?? 0);
      if (!recent) legacy.add(s.id);
      else for (const r of recent) rememberRecent(s, r.turn, r.deliveries);
      // B1：恢复出来的会话在首次请求时核对日志是否有快照之后的新轮次（快照写失败/落后）
      this.recentCheck.add(s.id);
      const n = Number(s.id.replace(/^conv_/, ""));
      if (Number.isFinite(n) && n > this.nextId) this.nextId = n;
      restored.push(s.id);
    }
    // #123 P1-1：只恢复属于本次实际导入会话的 key；重复导入不覆盖内存中更新的缓存
    const restoredIds = new Set(restored);
    for (const entry of parsed.data.seen ?? []) {
      const sid = this.seenSessionId(entry.key);
      if (sid === undefined || !restoredIds.has(sid) || this.seen.has(entry.key)) continue;
      this.seen.set(entry.key, entry.events as ConversationEvent[]);
      if (legacy.has(sid)) {
        const s = this.sessions.get(sid)!;
        const r = readCommittedRound(entry.events, s.roomId, sid);
        if (r) rememberRecent(s, r.turn, r.deliveries);
      }
    }
    this.trim(this.seen, MAX_SEEN);
    // 只要出现 roomId 不一致的会话就降级：调用方应告警/重新加载正确快照（不静默吞掉）
    return {
      restored: restored.length, degraded: mismatched, sessions: restored,
      ...(mismatched ? { reason: "mismatched-room" as const } : {}),
    };
  }

  /**
   * #123 P1-1：路由层据此判定「ledger 里 committed 的 clientTurnId」是否对应 host 真重放。
   * 只有幂等缓存里确实有一条 conversation.committed，才算真重放；否则 ledger 与缓存已失配，
   * 不能放行（否则会生成未计费的新回合）。
   */
  hasCommitted(sessionId: Id, actorId: string, clientTurnId: string): boolean {
    const key = JSON.stringify([sessionId, actorId, clientTurnId]);
    return this.seen.get(key)?.some((e) => e.type === "conversation.committed") ?? false;
  }

  /** 同上，但按房间取当前可续聊会话后判定；路由层在 openOrReuse 之前拿不到 sessionId */
  hasCommittedByRoom(roomId: RoomId, actorId: string, clientTurnId: string): boolean {
    const s = this.getByRoom(roomId);
    return s ? this.hasCommitted(s.id, actorId, clientTurnId) : false;
  }

  /**
   * B1：启动时某房间的会话快照缺失/损坏 → 下次为该房间新开会话时，从已提交事件补回上一段近期对话。
   * 只影响该房间，且每项只消费一次（不每轮扫日志）。
   */
  markMissingSnapshot(roomId: RoomId): void {
    this.openRecovery.add(roomId);
  }

  /**
   * B1：快照投影缺失/落后时用**已提交投递**补近期上下文（每位收件者最近 6 轮）。
   * - 新会话（turn=0 且启动时该房快照缺失）：只恢复近期对话，**不继承旧 turn 额度**：
   *   会话 turn 仍从 0 起（旧会话即使 maxTurns 已满也不会复活、新会话额度从头算），
   *   提示词轮次编号用一个展示偏移接在恢复内容之后；
   * - 快照恢复的会话：只补日志里比快照更新的轮次（同会话真实发生的提交，额度照常累计；
   *   若补到 maxTurns 则按既有语义关闭，不复活）。
   * 投递自带逐收件者 channels，私语正文只到收件人、旁听只有可见的 action/notice，不会串人。
   */
  private async ensureRecentContext(s: ConversationSessionV2): Promise<void> {
    const adopt = s.turn === 0 && this.openRecovery.has(s.roomId);
    const check = this.recentCheck.has(s.id);
    if (!adopt && !check) return;
    this.recentCheck.delete(s.id);
    if (adopt) this.openRecovery.delete(s.roomId);
    try {
      const rounds = await readRecentRounds(this.deps.store, s.roomId, adopt ? {} : { sessionId: s.id });
      if (!rounds.length) return;
      const maxLogTurn = rounds[rounds.length - 1]!.turn;
      if (adopt) {
        // 不继承旧额度：turn 保持 0；历史轮次只做提示词展示（偏移 = 恢复段最大 turn）
        setRoundOffset(s, maxLogTurn);
        for (const round of rounds) rememberRecent(s, round.turn, round.deliveries);
        s.lastLocId = this.deps.store.state(s.roomId).room.scene.locId;
        return;
      }
      const offset = roundOffsetOf(s);
      const maxExistingDisplay = snapshotRecent(s).reduce((max, round) => Math.max(max, round.turn), 0);
      const maxExistingQuota = Math.max(0, maxExistingDisplay - offset);
      if (maxLogTurn > s.turn) s.turn = maxLogTurn;
      for (const round of rounds) {
        if (round.turn > maxExistingQuota) rememberRecent(s, round.turn + offset, round.deliveries);
      }
      // 补上的轮次已把额度用满 → 按既有语义关掉，不能复活已结束的会话
      if (s.turn >= s.maxTurns) s.status = "closed";
    } catch {
      // 兜底恢复失败不阻断本轮；把待检查标记放回去，下次请求再试
      if (adopt) this.openRecovery.add(s.roomId);
      else this.recentCheck.add(s.id);
    }
  }

  /** 插话超时恢复；返回被恢复的会话 id（保留旧签名供 server tick 使用） */
  resumeExpired(now = this.deps.now?.() ?? Date.now()): Id[] {
    return this.resumeExpiredEvents(now).flatMap((e) => (e.type === "conversation.phase" ? [e.sessionId] : []));
  }

  /**
   * 与 resumeExpired 同源，但带回可下发给前端的 phase 事件。
   * ④ 带 sessionId 时只恢复该会话：全局 tick 仍可扫全部，但某会话的回合流不能混入别人的超时事件。
   */
  resumeExpiredEvents(now = this.deps.now?.() ?? Date.now(), sessionId?: Id): ConversationEvent[] {
    const out: ConversationEvent[] = [];
    for (const s of this.sessions.values()) {
      if (sessionId !== undefined && s.id !== sessionId) continue;
      if (s.phase === "listening" && s.listenSince !== undefined && now - s.listenSince >= this.deps.policy.listenTimeoutMs) {
        s.phase = "speaking";
        s.listenSince = undefined;
        out.push({ type: "conversation.phase", sessionId: s.id, phase: "speaking" });
      }
    }
    return out;
  }

  async *run(sessionId: Id, input: ConversationTurnInput): AsyncIterable<ConversationEvent> {
    const roomId = this.sessions.get(sessionId)?.roomId ?? "";
    const events = await this.exclusive(roomId, () => this.runInner(sessionId, input));
    for (const ev of events) yield ev;
  }

  private exclusive<T>(roomId: RoomId, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(roomId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => undefined, () => undefined);
    this.chains.set(roomId, tail);
    void tail.finally(() => {
      if (this.chains.get(roomId) === tail) this.chains.delete(roomId);
    });
    return next;
  }

  private async runInner(sessionId: Id, input: ConversationTurnInput): Promise<ConversationEvent[]> {
    const actorId = input.utterance?.speaker ?? input.interject ?? "sys";
    const key = JSON.stringify([sessionId, actorId, input.clientTurnId]);
    const cached = this.seen.get(key);
    if (cached) return [...cached];

    const s = this.sessions.get(sessionId);
    if (!s || s.status === "closed") {
      return [{ type: "conversation.error", sessionId, code: "E_DIALOGUE_NOT_FOUND", message: this.deps.policy.messages.sessionNotFound }];
    }
    // 落盘重试：flush 失败时只重试 flush；arbiter 写盘失败时提案从未落库，用同一 cause 重新裁决
    const pending = this.pendingFlush.get(key);
    if (pending) {
      let applied = pending.applied;
      if (pending.retry) {
        applied = await this.deps.arbiter.apply(pending.roomId, pending.retry.ops, pending.retry.cause, {
          expectedSeq: pending.retry.expectedSeq, captureState: true, expectAttrs: pending.retry.expectAttrs,
          ...(pending.retry.deliveryRecords?.length ? { deliveryRecords: pending.retry.deliveryRecords } : {}),
        });
        if (!applied.ok) {
          const retryable = applied.error?.code === "E_STORE_FAULT";
          if (!retryable) this.pendingFlush.delete(key);
          return [{
            type: "conversation.error", sessionId,
            code: applied.error?.code ?? "E_STORE_FAULT",
            message: applied.error?.message ?? this.deps.policy.messages.storeUnavailable,
            retryable,
          }];
        }
        for (const ev of applied.events) this.deps.memory.ingest(ev);
      }
      try {
        await this.deps.store.flush(pending.roomId);
      } catch (error) {
        const uncertain = isRoomSyncFault(error);
        if (uncertain) this.pendingFlush.delete(key);
        return [{
          type: "conversation.error", sessionId, code: "E_STORE_FAULT",
          message: uncertain ? error.message : this.deps.policy.messages.storeUnavailable,
          retryable: !uncertain,
        }];
      }
      // 用当前快照而非失败当时的快照：若期间别的回合已推进地点，不回写旧值
      if (pending.beforeLocId !== undefined && pending.s.lastLocId === pending.beforeLocId) {
        pending.s.lastLocId = this.deps.store.state(pending.roomId).room.scene.locId;
      }
      const done = await this.commitWithState(pending.s, applied, pending.outcomes);
      const all = [...pending.out, done];
      // 落盘重试成功后也要记账，否则同一轮 auto 会被重复放行
      if (pending.auto) pending.s.autoRounds = (pending.s.autoRounds ?? 0) + 1;
      rememberRecent(pending.s, displayTurn(pending.s, pending.s.turn), pending.fresh);
      this.remember(key, all);
      this.pendingFlush.delete(key);
      return all;
    }

    // B1：快照写失败/落后/缺失时，重启后首次请求从已提交投递补近期上下文（每会话一次，不每轮扫日志）
    await this.ensureRecentContext(s);
    // 兜底恢复可能把落后快照补到 maxTurns（或发现该会话早已结束）：必须在预算/模型/写入之前终止，
    // 否则会以 turn+1 继续提交、把已关闭会话复活。已知幂等重放在上面的 seen 缓存已提前返回。
    const statusAfterRecovery: ConversationSessionV2["status"] = s.status;
    if (statusAfterRecovery !== "open" || s.turn >= s.maxTurns) {
      return [{ type: "conversation.error", sessionId, code: "E_DIALOGUE_NOT_FOUND", message: this.deps.policy.messages.sessionNotFound }];
    }

    // 放在幂等命中、会话校验与落盘重试之后：重放/重试旧回合不应清空另一个 host 正在用的波次预算
    this.deps.budget?.beginTick(s.roomId);
    const now = this.deps.now?.() ?? Date.now();
    // #136：玩家沉默期的 NPC-NPC 自主推进，最多 maxAutoRounds 轮
    if (input.auto) {
      if (!input.utterance && (s.autoRounds ?? 0) >= this.deps.policy.maxAutoRounds) {
        // reason 是机器可读标记：notice 文案来自 content 配置（可改语言），客户端不能靠文本匹配
        return [{ type: "conversation.notice", text: this.deps.policy.messages.autoLimit, reason: "autoLimit" }];
      }
    }
    // ④ 只把本会话到期的 phase 事件塞进本回合返回流
    const out: ConversationEvent[] = [...this.resumeExpiredEvents(now, sessionId)];
    try {
      await runStep(this.deps, s, input, out, now, (ss, a, outcomes) => this.commitWithState(ss, a, outcomes));
    } catch (e) {
      if (isRoomSyncFault(e)) {
        // 提交结果待核对，丢弃本轮尚未发布的事件。
        return [{ type: "conversation.error", sessionId, code: e.code, message: e.message, retryable: false }];
      }
      if (e instanceof StoreFlushError) {
        // 先冻结 out 再追加错误，重试时才不会重复 yield 上一轮的 E_STORE_FAULT
        this.pendingFlush.set(key, {
          roomId: e.roomId, s, applied: e.applied, out: [...out], fresh: e.fresh,
          beforeLocId: s.lastLocId, retry: e.retry, outcomes: e.outcomes,
          auto: !!input.auto && !input.utterance,
        });
        this.trim(this.pendingFlush, MAX_PENDING);
        // ③ 外部事件只在提交成功后发布：失败时只回可重试错误
        out.length = 0;
        out.push({ type: "conversation.error", sessionId, code: "E_STORE_FAULT", message: e.message, retryable: true });
      } else {
        out.push({
          type: "conversation.error",
          sessionId,
          code: "E_MODULE_FAULT",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
    if (input.auto && !input.utterance && out.some((e) => e.type === "conversation.committed")) {
      s.autoRounds = (s.autoRounds ?? 0) + 1;
    }
    if (!out.some((e) => e.type === "conversation.error" && e.retryable)) this.remember(key, out);
    return out;
  }

  private trim<T>(map: Map<string, T>, max: number): void {
    while (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) return;
      map.delete(oldest);
    }
  }

  /** 会话淘汰不能踢掉仍有 pendingFlush 的会话（三审 P3-⑤） */
  private trimSessions(): void {
    while (this.sessions.size > MAX_SESSIONS) {
      const pendingIds = new Set([...this.pendingFlush.values()].map((p) => p.s.id));
      const all = [...this.sessions.values()];
      const victim = all.find((ss) => ss.status === "closed" && !pendingIds.has(ss.id))
        ?? all.find((ss) => !pendingIds.has(ss.id));
      if (!victim) return; // 全部都有 pendingFlush，宁可暂时超限也不能丢待重试会话
      this.sessions.delete(victim.id);
    }
  }

  private remember(key: string, events: ConversationEvent[]): void {
    this.seen.set(key, events);
    this.trim(this.seen, MAX_SEEN);
  }

  private async commitWithState(
    s: ConversationSessionV2,
    applied: ArbiterApplyResult,
    outcomes: NpcOutcome[],
  ): Promise<ConversationEvent> {
    const turn = ++s.turn;
    if (turn >= s.maxTurns) s.status = "closed";
    return {
      type: "conversation.committed",
      sessionId: s.id,
      turn,
      proposals: applied.applied,
      state: applied.stateAfter ?? await this.deps.store.snapshot(s.roomId),
      ...(outcomes.length ? { outcomes } : {}),
    };
  }
}
