/**
 * 场景道具检查的本地状态机（issue #180）。
 *
 * 只保存"当前这一次检查"的显示状态与正在等待的请求；发现文本只来自
 * 服务端 /story/inspect 的响应，题面里的秘密不会在这里预载或缓存。
 * 状态与场景上下文绑定：换场/换房/换步骤时同步清空，迟到的响应按请求号丢弃，
 * 避免旧场景的发现串到新场景。
 */
import type { StoryProp } from "./story-api.ts";

export type PropInspectPhase = "idle" | "pending" | "found" | "failed";

export interface PropInspectView {
  /** 发起检查时的场景上下文（房间/角色/室内/步骤/位置） */
  context: string;
  propId: string | null;
  phase: PropInspectPhase;
  /** 只放服务端返回的发现；pending/失败时为空 */
  facts: string[];
  error: string;
  /** 当前在途请求号；0 表示没有在途请求 */
  requestId: number;
}

export interface PropInspectState extends PropInspectView {
  nextId: number;
}

export interface PropInspectRequest {
  id: number;
  context: string;
  propId: string;
}

export interface PropInspectOutcome {
  ok?: boolean;
  facts?: readonly string[];
  error?: string;
  /** 同一时间已有别的调查写操作：不是失败，也不留下提示 */
  skipped?: boolean;
}

export const INSPECT_FAILED_TEXT = "检查没有成功，请再试一次。";

export function createPropInspectState(): PropInspectState {
  return { context: "", propId: null, phase: "idle", facts: [], error: "", requestId: 0, nextId: 1 };
}

export function propInspectContext(parts: {
  roomId: string;
  actorId: string;
  interiorId: string | null;
  step: string | null;
  locId: string | null;
}): string {
  // JSON 数组避免任何字段里带分隔符造成两段上下文撞车。
  return JSON.stringify([parts.roomId, parts.actorId, parts.interiorId ?? "", parts.step ?? "", parts.locId ?? ""]);
}

/** 只取当前室内地点上的道具；同一 id 只标一次，顺序沿用服务端。 */
export function inspectablePropsAt(props: readonly StoryProp[] | undefined, interiorId: string | null): StoryProp[] {
  if (!interiorId || !props) return [];
  const seen = new Set<string>();
  const out: StoryProp[] = [];
  for (const prop of props) {
    if (prop.locId !== interiorId || seen.has(prop.id)) continue;
    seen.add(prop.id);
    out.push(prop);
  }
  return out;
}

function cleared(state: PropInspectState, context: string): PropInspectState {
  return { ...state, context, propId: null, phase: "idle", facts: [], error: "", requestId: 0 };
}

/** 场景上下文变化时清空旧提示；请求号保留递增，旧请求永远对不上新的等待。 */
export function syncPropInspectContext(state: PropInspectState, context: string): PropInspectState {
  if (state.context === context) return state;
  return cleared(state, context);
}

export function beginPropInspect(
  state: PropInspectState,
  context: string,
  propId: string,
  locked: boolean,
): { state: PropInspectState; request: PropInspectRequest | null } {
  if (locked) return { state, request: null };
  const base = syncPropInspectContext(state, context);
  // 提交中防连点：无论点的是同一个还是另一个道具，都等当前请求落地。
  if (base.phase === "pending") return { state: base, request: null };
  // 同一个道具的发现已经展开：重复点击只保留现有发现，不再多发一次检查。
  if (base.phase === "found" && base.propId === propId) return { state: base, request: null };
  const id = base.nextId;
  return {
    state: { ...base, propId, phase: "pending", facts: [], error: "", requestId: id, nextId: id + 1 },
    request: { id, context, propId },
  };
}

export function settlePropInspect(
  state: PropInspectState,
  request: PropInspectRequest,
  outcome: PropInspectOutcome,
  currentContext: string,
): PropInspectState {
  // 场景已经换了：清掉旧上下文，但不碰新场景里的任何检查状态。
  if (request.context !== currentContext) {
    return state.context === request.context ? syncPropInspectContext(state, currentContext) : state;
  }
  const base = syncPropInspectContext(state, currentContext);
  if (base.phase !== "pending" || base.requestId !== request.id || base.propId !== request.propId) return base;
  if (outcome.skipped) return cleared(base, currentContext);
  if (outcome.ok) {
    const facts = (outcome.facts ?? []).filter((fact): fact is string => typeof fact === "string" && fact.trim().length > 0);
    return { ...base, phase: "found", facts, error: "", requestId: 0 };
  }
  return { ...base, phase: "failed", facts: [], error: outcome.error?.trim() || INSPECT_FAILED_TEXT, requestId: 0 };
}

export interface PropFeedbackPlacement {
  left: number;
  top: number;
}

/**
 * 把反馈卡固定在当前道具附近，同时夹在视口内（窄屏/靠近镜头边缘时不至于被裁掉）。
 * 优先放在道具上方，上方放不下就放下方；都放不下时尽量靠下，避免盖住顶部 HUD。
 * x/y 是道具在室内视口里的像素中心。
 */
export function placePropFeedback(input: {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  gap?: number;
  pad?: number;
}): PropFeedbackPlacement {
  const pad = input.pad ?? 10;
  const gap = input.gap ?? 28;
  const maxLeft = Math.max(pad, input.viewportWidth - pad - input.width);
  const maxTop = Math.max(pad, input.viewportHeight - pad - input.height);
  const left = Math.max(pad, Math.min(maxLeft, input.x - input.width / 2));
  const above = input.y - gap - input.height;
  const below = input.y + gap;
  let top: number;
  if (above >= pad && above <= maxTop) top = above;
  else if (below >= pad && below <= maxTop) top = below;
  else top = Math.max(pad, Math.min(maxTop, below));
  return { left, top };
}

/** 收起已展示的发现/失败提示；请求还在途时不收起，等它落地后由请求号判定。 */
export function dismissPropInspect(state: PropInspectState, context: string): PropInspectState {
  const base = syncPropInspectContext(state, context);
  if (base.phase === "pending") return base;
  return cleared(base, context);
}
