import { useEffect, useRef, useState } from "react";
import {
  endStory, fetchStoryView, inspectStory, verifyStory,
  type EndingChoice, type Investigation,
} from "./story-api.ts";

import { nextInquiry, verifyAttempt, type VerifyAttempt } from "./inquiry.ts";
import type { UtteranceDraft } from "./conversation-api.ts";

export function useInvestigation(roomId: string, enabled: boolean) {
  const connection = useRef<AbortController | null>(null);
  const recent = useRef<ReturnType<typeof nextInquiry>>(undefined);
  const attempt = useRef<VerifyAttempt>(undefined);
  const submitting = useRef(false);
  /** 当前房间：followUp 有 await，回来时必须确认还在同一个房间，避免换房后写到新房 */
  const roomRef = useRef(roomId);
  roomRef.current = roomId;
  /**
   * 自动核对占位：按「房间 + 当前步骤」隔离（换房/换步骤后互不影响，不跨房污染）。
   * 读最新视图**之前**就占位，同一 clientTurnId 的并发（含断流重试回放）只发一次核对。
   */
  const autoIssued = useRef<{ scope: string; ids: Set<string> }>({ scope: "", ids: new Set() });
  const [view, setView] = useState<Investigation>();
  const [facts, setFacts] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const autoScope = () => {
    const scope = `${roomId}\u0000${view?.step ?? ""}`;
    if (autoIssued.current.scope !== scope) autoIssued.current = { scope, ids: new Set() };
    return autoIssued.current;
  };

  function refresh(signal: AbortSignal) {
    return fetchStoryView(roomId, signal).then((result) => {
      if (!signal.aborted) setView(result.investigation);
    });
  }

  useEffect(() => {
    recent.current = undefined;
    attempt.current = undefined;
    autoIssued.current = { scope: "", ids: new Set() };
    setView(undefined);
    setFacts([]);
    setError("");
    setPending(false);
    submitting.current = false;
    if (!roomId || !enabled) return;
    const controller = new AbortController();
    connection.current = controller;
    void refresh(controller.signal).catch(() => {
      if (!controller.signal.aborted) setError("调查进度暂时无法读取。");
    });
    return () => {
      controller.abort();
      connection.current = null;
    };
  }, [roomId, enabled]);

  async function run(action: (signal: AbortSignal, step: string) => Promise<{
    investigation: Investigation; facts: string[]; accepted?: boolean;
    ending?: { id: string; label: string; reply: string };
  }>): Promise<boolean> {
    const signal = connection.current?.signal;
    if (!signal || !view?.current || submitting.current) return false;
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const result = await action(signal, view.step);
      if (signal.aborted) return false;
      setView(result.investigation);
      setFacts(result.facts ?? (result.ending ? [result.ending.reply] : []));
      return true;
    } catch (e) {
      if (!signal.aborted) {
        setError(e instanceof Error ? e.message : "调查暂时无法提交。");
        await refresh(signal).catch(() => {});
      }
      return false;
    } finally {
      if (!signal.aborted) {
        submitting.current = false;
        setPending(false);
      }
    }
  }

  function inspect(propId: string): Promise<boolean> {
    return run((signal, step) => inspectStory(roomId, step, propId, signal));
  }

  function verify(text: string, target?: string): Promise<boolean> {
    const key = `${view?.step ?? ""}\u0000${target ?? ""}\u0000${text}`;
    // 断流/失败后重试复用同一请求 ID：服务端按 ID 命中已完成判定就直接恢复。
    const next = verifyAttempt(attempt.current, key, () => `verify_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`);
    attempt.current = next;
    return run((signal, step) => verifyStory(roomId, step, text, target, signal, next.id)).then((ok) => {
      if (ok && attempt.current?.id === next.id) attempt.current = undefined;
      return ok;
    });
  }

  /**
   * 定向发言成功结算后的自动核对（P1-1/P1-2/P1-3）。
   * 调用方（App.dispatchConversationTurn）已经用真实 SSE 事件确认过「目标 NPC 回复且玩家收到」，
   * 这里只负责读最新的调查视图、决定要不要发、以及用稳定 ID 去重。
   * - `requestId`：`chat_<clientTurnId>`，服务端按房间+玩家+请求 ID 去重（重放直接恢复回执）；
   * - `utteranceId`：玩家这一句的服务端稳定 ID，断流重试回放时不变（不用正文匹配）。
   */
  async function followUp(draft: UtteranceDraft, requestId: string, utteranceId?: string) {
    const room = roomId;
    const signal = connection.current?.signal;
    if (!signal || signal.aborted || !view?.current || !draft.target || draft.mode !== "addressed") return;
    // 先占位再 await：同一回合（含断流重试回放、并发）只允许发一次核对。
    const scope = autoScope();
    if (scope.ids.has(requestId)) return;
    scope.ids.add(requestId);
    // 行走和对话会改变在场条件，不用发送前缓存的 ready。
    const latest = await fetchStoryView(room, signal).catch(() => undefined);
    if (!latest || signal.aborted || roomRef.current !== room || latest.step !== view.step) {
      // 没有真正发出：释放占位（换房/换步骤后仍可重新判定，不把「没发」永久当「已发」）。
      scope.ids.delete(requestId);
      return;
    }
    const inquiry = nextInquiry(latest.investigation, draft, recent.current, utteranceId);
    recent.current = inquiry;
    if (!inquiry) {
      scope.ids.delete(requestId);
      return;
    }
    const sent = { value: false };
    const ok = await run(async (s, step) => {
      sent.value = true;
      const result = await verifyStory(room, step, inquiry.text, inquiry.target, s, `chat_${requestId}`);
      if (!s.aborted && result.accepted) recent.current = undefined;
      return result.accepted ? result : { ...result, facts: [] };
    });
    // run 因 submitting/取消提前返回时并没有发出核对，不能永久占用占位；真失败保留占位，转手动重试。
    if (!ok && (!sent.value || signal.aborted)) scope.ids.delete(requestId);
  }

  function ending(choice: EndingChoice["id"]): Promise<boolean> {
    return run((signal) => endStory(roomId, choice, signal));
  }

  function reload() {
    const signal = connection.current?.signal;
    if (!signal) return;
    setError("");
    void refresh(signal).catch(() => {
      if (!signal.aborted) setError("调查进度暂时无法读取。");
    });
  }

  return { view, facts, error, pending, inspect, verify, followUp, ending, reload };
}
