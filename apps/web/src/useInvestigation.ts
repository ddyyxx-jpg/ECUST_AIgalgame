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
  const [view, setView] = useState<Investigation>();
  const [facts, setFacts] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  function refresh(signal: AbortSignal) {
    return fetchStoryView(roomId, signal).then((result) => {
      if (!signal.aborted) setView(result.investigation);
    });
  }

  useEffect(() => {
    recent.current = undefined;
    attempt.current = undefined;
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

  async function followUp(draft: UtteranceDraft, id: string) {
    const signal = connection.current?.signal;
    if (!signal || signal.aborted || !view?.current || !draft.target || draft.mode !== "addressed") return;
    // 行走和对话会改变在场条件，不用发送前缓存的 ready。
    const latest = await fetchStoryView(roomId, signal).catch(() => undefined);
    if (!latest || signal.aborted || latest.step !== view.step) return;
    const inquiry = nextInquiry(latest.investigation, draft, recent.current);
    recent.current = inquiry;
    if (!inquiry) return;
    await run(async (s, step) => {
      const result = await verifyStory(roomId, step, inquiry.text, inquiry.target, s, `chat_${id}`);
      if (!s.aborted && result.accepted) recent.current = undefined;
      return result.accepted ? result : { ...result, facts: [] };
    });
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
