import { describe, expect, it } from "vitest";
import { actionCueFor, currentTask, gateMatches, nextTask, taskMatches } from "./tasks.ts";
import type { Task } from "./scenarios.ts";

const TASKS: Task[] = [
  {
    id: "t1",
    title: "把还书车送到闭架库",
    detail: "推车到门口",
    location: "图书馆 · 三楼闭架库",
    reason: "今晚值班",
    doneAtLoc: "loc_library",
    doneKeywords: ["还书车", "闭架库"],
    actionCue: "把还书车停在闭架库门口",
  },
  {
    id: "t2",
    title: "问古籍部老师",
    detail: "问备用钥匙",
    location: "第一教学楼 · 古籍部",
    reason: "门没有被撬",
    doneAtLoc: "loc_teaching_1",
    doneOnTalk: "npc_yan",
    doneKeywords: ["钥匙", "备用"],
  },
];

describe("taskMatches", () => {
  it("地点、对象、关键词都对才完成", () => {
    expect(taskMatches(TASKS[0]!, "我把还书车推过去", "loc_library", null)).toBe(true);
    expect(taskMatches(TASKS[0]!, "我把还书车推过去", "loc_canteen", null)).toBe(false);
    expect(taskMatches(TASKS[1]!, "备用钥匙在哪", "loc_teaching_1", "npc_yan")).toBe(true);
    expect(taskMatches(TASKS[1]!, "备用钥匙在哪", "loc_teaching_1", "npc_lin")).toBe(false);
    expect(taskMatches(TASKS[1]!, "你好", "loc_teaching_1", "npc_yan")).toBe(false);
  });

  it("担架任务必须走到道具附近", () => {
    const stretcherTask: Task = { ...TASKS[0]!, id: "t0", doneNearProp: "lib_stretcher" };
    expect(taskMatches(stretcherTask, "还书车", "loc_library", null, "lib_stretcher")).toBe(true);
    expect(taskMatches(stretcherTask, "还书车", "loc_library", null, null)).toBe(false);
    expect(taskMatches(stretcherTask, "还书车", "loc_library", null, "other_prop")).toBe(false);
  });

  it("点开 NPC 但没有行动文本不算完成", () => {
    expect(taskMatches(TASKS[1]!, "", "loc_teaching_1", "npc_yan")).toBe(false);
  });

  it("话里带关键词但没到地点不算", () => {
    expect(taskMatches(TASKS[1]!, "我去问备用钥匙", "loc_library", "npc_yan")).toBe(false);
  });
});

describe("gateMatches 临时事实门", () => {
  const gated: Task = {
    ...TASKS[1]!,
    gateGroups: [["钥匙"], ["另一把", "少", "古籍部"]],
  };

  it("每组至少命中一个事实才过", () => {
    expect(gateMatches(gated, "钥匙板少了一把，另一把在谁手里")).toBe(true);
    expect(gateMatches(gated, "钥匙在谁手里")).toBe(false);
    expect(gateMatches(gated, "另一把在古籍部")).toBe(false);
    expect(gateMatches(gated, "你好")).toBe(false);
  });

  it("没有 gateGroups 的旧任务仍兼容", () => {
    expect(gateMatches(TASKS[0]!, "随便说")).toBe(true);
  });
});

describe("currentTask / nextTask / actionCueFor", () => {
  it("只推进一件，下一件在完成后才出现", () => {
    expect(currentTask(TASKS, [])?.id).toBe("t1");
    expect(nextTask(TASKS, [])?.id).toBe("t2");
    expect(currentTask(TASKS, ["t1"])?.id).toBe("t2");
    expect(nextTask(TASKS, ["t1"])).toBeNull();
    expect(currentTask(TASKS, ["t1", "t2"])).toBeNull();
  });

  it("需要具体动作的任务会在命中条件时补 action", () => {
    expect(actionCueFor(TASKS[0]!, "还书车到了", "loc_library", null)).toBe("把还书车停在闭架库门口");
    expect(actionCueFor(TASKS[0]!, "你好", "loc_library", null)).toBeUndefined();
    expect(actionCueFor(TASKS[1]!, "钥匙", "loc_teaching_1", "npc_yan")).toBeUndefined();
  });
});
