/**
 * 任务索引：本地只存"哪几条已经做完"，权威剧情仍由服务端对话推进。
 *
 * 为什么放在前端：任务不是世界状态，不需要 Arbiter；玩家刷新/重进同一个房间时，
 * 只恢复"我做过哪几步"，避免把任务进度写进 canon 或服务端状态。
 */
import type { Task } from "./scenarios.ts";

const DONE_PREFIX = "night.tasks.v1";
const OPEN_KEY = "night.taskOpen.v1";

function storageKey(roomId: string, scenarioId: string): string {
  return `${DONE_PREFIX}.${scenarioId}.${roomId}`;
}

export function loadTaskDone(roomId: string, scenarioId: string | undefined): string[] {
  if (typeof window === "undefined" || !roomId || !scenarioId) return [];
  try {
    const raw = window.localStorage.getItem(storageKey(roomId, scenarioId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function saveTaskDone(roomId: string, scenarioId: string | undefined, done: string[]): void {
  if (typeof window === "undefined" || !roomId || !scenarioId) return;
  try {
    window.localStorage.setItem(storageKey(roomId, scenarioId), JSON.stringify(done));
  } catch {
    // 本地存储被禁用时只影响刷新恢复，不影响这一局的任务推进。
  }
}

export function loadTaskOpen(): boolean {
  if (typeof window === "undefined") return true;
  try {
    return window.localStorage.getItem(OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

export function saveTaskOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    // 同上。
  }
}

/** 一条任务是否被这次行动满足：地点、对象、关键词三者都过才完成。 */
export function taskMatches(
  task: Task,
  actionText: string,
  locId: string,
  talkingId: string | null | undefined,
  nearPropId?: string | null,
): boolean {
  if (task.doneAtLoc && task.doneAtLoc !== locId) return false;
  if (task.doneOnTalk && task.doneOnTalk !== (talkingId ?? "")) return false;
  if (task.doneNearProp && task.doneNearProp !== (nearPropId ?? "")) return false;
  const words = task.doneKeywords ?? [];
  if (words.length === 0) return true;
  const text = actionText.replace(/\s+/gu, "");
  return words.some((word) => text.includes(word.replace(/\s+/gu, "")));
}

export function currentTask(tasks: Task[] | undefined, done: string[]): Task | null {
  return tasks?.find((task) => !done.includes(task.id)) ?? null;
}

/** 临时事实门：每组至少一个词命中；没有 gateGroups 时兼容旧逻辑。 */
export function gateMatches(task: Task, actionText: string): boolean {
  if (!task.gateGroups || task.gateGroups.length === 0) return true;
  const text = actionText.replace(/\s+/gu, "");
  return task.gateGroups.every((group) =>
    group.some((word) => text.includes(word.replace(/\s+/gu, ""))),
  );
}

export function nextTask(tasks: Task[] | undefined, done: string[]): Task | null {
  const current = currentTask(tasks, done);
  if (!current) return null;
  const index = tasks?.findIndex((task) => task.id === current.id) ?? -1;
  return index >= 0 ? tasks?.[index + 1] ?? null : null;
}

/** 当前任务需要补动作时，给服务端一条具体动作（例如"把书放到台面上"）。 */
export function actionCueFor(
  task: Task | null,
  actionText: string,
  locId: string,
  talkingId: string | null | undefined,
  nearPropId?: string | null,
): string | undefined {
  if (!task?.actionCue) return undefined;
  return taskMatches(task, actionText, locId, talkingId, nearPropId) ? task.actionCue : undefined;
}
