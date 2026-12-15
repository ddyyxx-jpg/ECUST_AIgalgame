import { describe, expect, it } from "vitest";
import type { EndingChoice, Investigation } from "./story-api.ts";
import {
  endingPanelReducer,
  findEndingChoice,
  INITIAL_ENDING_PANEL,
  reachedEnding,
  resolveEndingCard,
  storyEndingOf,
  type EndingPanelState,
} from "./ending-flow.ts";

const CHOICES: EndingChoice[] = [
  { id: "police", label: "样例选项一", confirm: "确认样例一？" },
  { id: "principal", label: "样例选项二", confirm: "确认样例二？" },
  { id: "broker", label: "样例选项三", confirm: "确认样例三？" },
  { id: "keep", label: "样例选项四", confirm: "确认样例四？" },
];

const JOURNAL = ["样例记录一", "样例记录二", "样例记录三", "样例结局记录（脱敏）"];

function makeView(overrides: Partial<Investigation> = {}): Investigation {
  return {
    step: "t15",
    completed: 14,
    total: 15,
    briefing: { identity: "样例身份", situation: "样例案情", objective: "样例目标" },
    current: {
      title: "样例步骤",
      detail: "样例细节",
      location: "样例地点",
      locId: "sample_loc",
      clue: "样例提示",
      props: [],
    },
    evidence: [],
    verify: null,
    endings: CHOICES,
    journal: JOURNAL.slice(0, 3),
    ...overrides,
  };
}

function endedView(overrides: Partial<Investigation> = {}): Investigation {
  return makeView({
    step: "end_1",
    completed: 15,
    current: null,
    endings: [],
    journal: JOURNAL,
    ...overrides,
  });
}

function select(state: EndingPanelState, id: EndingChoice["id"]): EndingPanelState {
  return endingPanelReducer(state, { type: "select", id });
}

describe("结局选择与确认的纯状态", () => {
  it("四个选项各自选中后都指向对应的 confirm，改选会换成新选项", () => {
    let state = INITIAL_ENDING_PANEL;
    for (const choice of CHOICES) {
      state = select(state, choice.id);
      expect(state.selected).toBe(choice.id);
      expect(findEndingChoice(CHOICES, state.selected)).toEqual(choice);
      expect(findEndingChoice(CHOICES, state.selected)?.confirm).toBe(choice.confirm);
    }
    expect(new Set(CHOICES.map((choice) => choice.confirm)).size).toBe(4);
  });

  it("取消清掉选择，确认在无选择时无效；服务端没给选项就没有可确认的对象", () => {
    const selected = select(INITIAL_ENDING_PANEL, "broker");
    const cancelled = endingPanelReducer(selected, { type: "cancel" });
    expect(cancelled).toEqual(INITIAL_ENDING_PANEL);
    expect(findEndingChoice(CHOICES, cancelled.selected)).toBeNull();
    expect(endingPanelReducer(cancelled, { type: "confirm" })).toEqual(cancelled);

    const empty = endingPanelReducer(INITIAL_ENDING_PANEL, { type: "confirm" });
    expect(empty.submitting).toBe(false);
    expect(findEndingChoice([], "police")).toBeNull();
  });

  it("只有明确确认才进入提交，等待期间的重复确认、改选、取消都被挡住", () => {
    const selected = select(INITIAL_ENDING_PANEL, "keep");
    expect(selected.submitting).toBe(false);

    const submitting = endingPanelReducer(selected, { type: "confirm" });
    expect(submitting).toEqual({ selected: "keep", submitting: true });
    // 双击：第二次确认不得改变提交中的状态。
    expect(endingPanelReducer(submitting, { type: "confirm" })).toBe(submitting);
    expect(endingPanelReducer(submitting, { type: "cancel" })).toBe(submitting);
    expect(endingPanelReducer(submitting, { type: "select", id: "police" })).toBe(submitting);
  });

  it("失败后只解锁、不丢选择：可原样重试，也可改选或取消", () => {
    const selected = select(INITIAL_ENDING_PANEL, "principal");
    const submitting = endingPanelReducer(selected, { type: "confirm" });
    const failed = endingPanelReducer(submitting, { type: "settle" });

    expect(failed).toEqual({ selected: "principal", submitting: false });
    expect(findEndingChoice(CHOICES, failed.selected)?.id).toBe("principal");
    expect(endingPanelReducer(failed, { type: "confirm" }).submitting).toBe(true);
    expect(endingPanelReducer(failed, { type: "cancel" }).selected).toBeNull();
    expect(select(failed, "police").selected).toBe("police");
  });
});

describe("结局响应与完成回看的纯逻辑", () => {
  it("只接受字段完整的 ending，坏成功包不拿来做收尾卡", () => {
    expect(storyEndingOf({ id: "police", label: "样例结局", reply: "样例正文" })).toEqual({
      id: "police",
      label: "样例结局",
      reply: "样例正文",
    });
    expect(storyEndingOf(null)).toBeUndefined();
    expect(storyEndingOf({ id: "police", label: "", reply: "样例正文" })).toBeUndefined();
    expect(storyEndingOf({ id: "police", label: "样例结局", reply: "   " })).toBeUndefined();
    expect(storyEndingOf({ id: "police", label: "样例结局" })).toBeUndefined();
  });

  it("成功响应匹配当前 step：收尾卡用返回的 label 与 reply", () => {
    const card = resolveEndingCard(endedView(), {
      id: "police",
      label: "样例结局名",
      reply: "样例响应正文",
      step: "end_1",
    });
    expect(card).toEqual({ label: "样例结局名", reply: "样例响应正文", restored: false });
    expect(card?.reply).not.toBe("样例结局记录（脱敏）");
  });

  it("刷新/重进房拿不到响应：只回看已完成状态和 journal 末条，不补标签、不预载其他结局", () => {
    const view = endedView();
    const card = resolveEndingCard(view, null);
    expect(card).toEqual({ label: null, reply: "样例结局记录（脱敏）", restored: true });
    expect(card?.reply).not.toContain("样例选项一");
    expect(card?.reply).not.toContain("样例选项二");
    // 旧响应属于别的 step 时同样不使用。
    expect(resolveEndingCard(view, {
      id: "police",
      label: "旧结局",
      reply: "旧响应正文",
      step: "end_2",
    })).toEqual({ label: null, reply: "样例结局记录（脱敏）", restored: true });
  });

  it("缺正文时用已有记录；响应有标签但正文为空时仍回退到 journal", () => {
    expect(resolveEndingCard(endedView(), {
      id: "police",
      label: "样例结局名",
      reply: "",
      step: "end_1",
    })).toEqual({ label: "样例结局名", reply: "样例结局记录（脱敏）", restored: true });
    expect(resolveEndingCard(endedView({ journal: [] }), null)).toBeNull();
    expect(resolveEndingCard(endedView({ journal: [""] }), null)).toBeNull();
  });

  it("未完成、还有可选结局、进度未满时都不展示完成回看", () => {
    expect(reachedEnding(makeView())).toBe(false);
    expect(resolveEndingCard(makeView(), null)).toBeNull();
    expect(resolveEndingCard(makeView({ current: null, endings: CHOICES, completed: 15 }), null)).toBeNull();
    expect(resolveEndingCard(endedView({ completed: 14 }), null)).toBeNull();
    expect(reachedEnding(undefined)).toBe(false);
  });
});
