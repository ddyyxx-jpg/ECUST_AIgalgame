/**
 * G5a-3b t9 陆廷真实 HTTP 夹具与判词构造。
 */
import { expect } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  move, post, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  T8_TEXT, reachT8Explicit,
} from "./closed-stacks-g5a3a.fixture.ts";
import { expectOk } from "./closed-stacks-g5a2.fixture.ts";

export const LIN = "npc_closed_lin";
export const MA = "npc_closed_ma";
export const ZHOU = "npc_closed_zhou";
export const T9_TASK = closedTasks[8]!;
export const T9_TESTIMONY = T9_TASK.testimony!.text;
export const T9_LOC = T9_TASK.doneAtLoc;
export const T9_POINTS_ATTR = "story_t9_points";
export const T9_VERIFY_RECEIPT_ATTR = "story_verify_receipt";

export const T9_TEXT_A = "陆馆长，1985 年的捐赠名单是你经手的吗？";
export const T9_TEXT_B = "今晚案发时你在哪？为什么去图书馆后门？";
export const T9_TEXT_AB = "1985 年的捐赠名单是不是你经手的？今晚你又为什么去后门？";

type Option = { type: "choice"; choice: string; probabilities: Record<string, number> };
function choice(hit: boolean, options: readonly [string, string]): Option {
  return hit
    ? { type: "choice", choice: options[0], probabilities: { [options[0]]: 1, [options[1]]: 0 } }
    : { type: "choice", choice: options[1], probabilities: { [options[0]]: 0, [options[1]]: 1 } };
}

export function t9Answers(
  a: "hit" | "miss",
  b: "hit" | "miss",
  x: "conflict" | "none" = "none",
): Record<string, unknown> {
  return {
    A: choice(a === "hit", ["hit", "miss"]),
    B: choice(b === "hit", ["hit", "miss"]),
    X: choice(x === "conflict", ["conflict", "none"]),
  };
}

export const T9_COMPLETE = t9Answers("hit", "hit");
export const T9_PARTIAL_A = t9Answers("hit", "miss");
export const T9_PARTIAL_B = t9Answers("miss", "hit");
export const T9_UNCHANGED = t9Answers("miss", "miss");

export const T9_BAD_PACKS: Array<[string, unknown]> = [
  ["空对象", {}],
  ["缺 B/X", { A: choice(true, ["hit", "miss"]) }],
  ["多 support 键", { ...T9_COMPLETE, support: choice(true, ["hit", "miss"]) }],
  ["A 概率和不为 1", { ...T9_COMPLETE, A: { type: "choice", choice: "hit", probabilities: { hit: 0.8, miss: 0.3 } } }],
  ["A 选择不是最大项", { ...T9_COMPLETE, A: { type: "choice", choice: "hit", probabilities: { hit: 0.2, miss: 0.8 } } }],
  ["B 选项非法", { ...T9_COMPLETE, B: { type: "choice", choice: "maybe", probabilities: { hit: 1, miss: 0 } } }],
  ["X 选择不是最大项", { ...T9_COMPLETE, X: { type: "choice", choice: "none", probabilities: { conflict: 0.9, none: 0.1 } } }],
  ["X 裸字符串", { ...T9_COMPLETE, X: "none" }],
  ["A 缺概率", { ...T9_COMPLETE, A: { type: "choice", choice: "hit" } }],
  ["概率非数字", { ...T9_COMPLETE, A: { type: "choice", choice: "hit", probabilities: { hit: "1", miss: 0 } } }],
];

/** 显式通过 t8，停在 t9；移动到馆办公室（陆廷所在）。 */
export async function reachT9(f: Fx, clientTurnId = "g5a3b-t8"): Promise<void> {
  await reachT8Explicit(f);
  expectOk(await verify(f, { step: "t8", target: "npc_closed_lu", text: T8_TEXT, clientTurnId }));
  expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs.story_step).toBe("t9");
  await move(f, "loc_teaching_1");
}

export function chat9(
  f: Fx,
  content: string,
  clientTurnId: string,
  opts: { target?: string | null; mode?: string; alias?: boolean } = {},
) {
  const mode = opts.mode ?? "addressed";
  const target = opts.target === undefined ? ZHOU : opts.target;
  if (opts.alias) {
    return post(f, `${f.path}/conversation/turns`, {
      actorId: f.actorId, clientTurnId, ...(target === null ? {} : { targetNpcId: target }), input: content,
    });
  }
  return post(f, `${f.path}/conversation`, {
    actorId: f.actorId,
    clientTurnId,
    utterance: { id: `utt_${clientTurnId}`, mode, ...(target === null ? {} : { target }), content },
  });
}
