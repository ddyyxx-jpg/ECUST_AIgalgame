/**
 * G5a-3a t7/t8 真实 HTTP 测试夹具。
 *
 * 复用已有真实 createApp/registerRoutes/FileStore 夹具与 G5a-2 路径助手；
 * 只注入模型/Jev 端口，不伪造权威状态。
 */
import { expect } from "vitest";
import { closedTasks } from "../../../content/story/closed-stacks/closed-stacks-data.ts";
import {
  move, post, verify, type Fx,
} from "./closed-stacks-g3.2b-c1-fixture.ts";
import {
  BAI, YAN, expectOk, reachT4Explicit, prepareT5, prepareT6,
} from "./closed-stacks-g5a2.fixture.ts";

export const JIN = "npc_closed_jin";
export const LU = "npc_closed_lu";
export const ZHOU = "npc_closed_zhou";

export const T7_TASK = closedTasks[6]!;
export const T8_TASK = closedTasks[7]!;
export const T9_TASK = closedTasks[8]!;
export const T7_TESTIMONY = T7_TASK.testimony!.text;
export const T8_TESTIMONY = T8_TASK.testimony!.text;
export const T4_TESTIMONY = closedTasks[3]!.testimony!.text;
export const T5_TESTIMONY = closedTasks[4]!.testimony!.text;
export const T6_TEXT =
  "少了的那本不是捐来的吧？第十二行墨色更深、扉页没有小方印，是不是后来补录的？";
export const T7_OLD_TEXT =
  "赵师傅，你收过盖着馆藏章的《四库全书总目》吗？卖书的人长什么样？";
export const T7_TEXT = T7_OLD_TEXT;
export const T8_TEXT = "18:10 你在侧门看见谁了？";

export async function reachT4(f: Fx): Promise<void> {
  await reachT4Explicit(f);
}

export async function reachT5(f: Fx): Promise<void> {
  await reachT4(f);
  expectOk(await verify(f, {
    step: "t4", target: BAI, text: "门锁上的划痕说明什么？她能不能自己锁门？", clientTurnId: "g5a3a-t4",
  }));
  await prepareT5(f);
}

export async function reachT6(f: Fx): Promise<void> {
  await reachT5(f);
  expectOk(await verify(f, {
    step: "t5", target: YAN, text: "你配过闭架库钥匙吗？部门钥匙使用会登记吗？", clientTurnId: "g5a3a-t5",
  }));
  await prepareT6(f);
}

/** 显式通过 t6，停在 t7；移动到一食堂（老赵所在）。 */
export async function reachT7(f: Fx, clientTurnId = "g5a3a-t6"): Promise<void> {
  await reachT6(f);
  expectOk(await verify(f, { step: "t6", text: T6_TEXT, clientTurnId }));
  expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs.story_step).toBe("t7");
  await move(f, "loc_canteen");
}

/** 显式通过 t7，停在 t8；移动到操场侧门（老孙所在）。 */
export async function reachT8Explicit(f: Fx, clientTurnId = "g5a3a-t7"): Promise<void> {
  await reachT7(f);
  expectOk(await verify(f, { step: "t7", target: JIN, text: T7_TEXT, clientTurnId }));
  expect((await f.deps.store.snapshot(f.roomId)).entities[f.actorId]!.attrs.story_step).toBe("t8");
  await move(f, "loc_playground");
}

/** 第二个聊天入口：/conversation/turns（alias 归一化）。 */
export function aliasChat(
  f: Fx,
  content: string,
  clientTurnId: string,
  targetNpcId: string,
) {
  return post(f, `${f.path}/conversation/turns`, {
    actorId: f.actorId, clientTurnId, targetNpcId, input: content,
  });
}
