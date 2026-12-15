import { describe, expect, it } from "vitest";
import {
  beginPropInspect,
  createPropInspectState,
  dismissPropInspect,
  inspectablePropsAt,
  placePropFeedback,
  propInspectContext,
  settlePropInspect,
  syncPropInspectContext,
  type PropInspectState,
} from "./prop-inspect.ts";
import type { StoryProp } from "./story-api.ts";

const stretcher: StoryProp = {
  id: "lib_stretcher", name: "担架", action: "查看工作证", x: 640, y: 830, locId: "loc_library",
};
const doorlock: StoryProp = {
  id: "lib_doorlock", name: "闭架库门锁", action: "看门锁", x: 520, y: 610, locId: "loc_library",
};
const keyboard: StoryProp = {
  id: "lib_keyboard", name: "钥匙板", action: "看钥匙板", x: 880, y: 560, locId: "loc_library",
};
const canteen: StoryProp = {
  id: "can_tray", name: "餐盘", action: "查看", x: 0, y: 0, locId: "loc_canteen",
};

function context(overrides: Partial<Parameters<typeof propInspectContext>[0]> = {}): string {
  return propInspectContext({
    roomId: "room_a", actorId: "plr_a", interiorId: "loc_library", step: "t1", locId: "loc_library", ...overrides,
  });
}

function pending(propId = stretcher.id, ctx = context()): { state: PropInspectState; request: { id: number; context: string; propId: string } } {
  const started = beginPropInspect(createPropInspectState(), ctx, propId, false);
  expect(started.request).not.toBeNull();
  return { state: started.state, request: started.request! };
}

function found(propId = stretcher.id, ctx = context()): PropInspectState {
  const run = pending(propId, ctx);
  return settlePropInspect(run.state, run.request, { ok: true, facts: ["服务端发现"] }, ctx);
}

describe("inspectablePropsAt", () => {
  it("只返回当前室内的道具，并按服务端顺序去重", () => {
    expect(inspectablePropsAt([stretcher, canteen, doorlock, { ...stretcher }], "loc_library").map((p) => p.id))
      .toEqual(["lib_stretcher", "lib_doorlock"]);
  });

  it("不在室内或没有道具时什么都不标", () => {
    expect(inspectablePropsAt([stretcher, canteen], null)).toEqual([]);
    expect(inspectablePropsAt(undefined, "loc_library")).toEqual([]);
    expect(inspectablePropsAt([canteen], "loc_library")).toEqual([]);
  });
});

describe("propInspectContext", () => {
  it("房间、角色、室内、步骤、位置任一变化都会换上下文", () => {
    const base = context();
    expect(context({ roomId: "room_b" })).not.toBe(base);
    expect(context({ actorId: "plr_b" })).not.toBe(base);
    expect(context({ interiorId: null })).not.toBe(base);
    expect(context({ step: "t2" })).not.toBe(base);
    expect(context({ locId: "loc_canteen" })).not.toBe(base);
    expect(context()).toBe(base);
  });
});

describe("prop inspection state machine", () => {
  it("检查前不预载任何发现；开始后只在 pending 等待服务端", () => {
    const initial = createPropInspectState();
    expect(initial.facts).toEqual([]);
    expect(initial.phase).toBe("idle");
    const run = pending();
    expect(run.state.phase).toBe("pending");
    expect(run.state.propId).toBe("lib_stretcher");
    expect(run.state.facts).toEqual([]);
    expect(run.state.error).toBe("");
  });

  it("忙时（locked）不发起检查，状态不变", () => {
    const initial = createPropInspectState();
    const started = beginPropInspect(initial, context(), stretcher.id, true);
    expect(started.request).toBeNull();
    expect(started.state).toBe(initial);
  });

  it("提交中连点同一个或另一个道具都不会再发请求", () => {
    const run = pending();
    const again = beginPropInspect(run.state, context(), stretcher.id, false);
    expect(again.request).toBeNull();
    expect(again.state).toBe(run.state);
    const other = beginPropInspect(run.state, context(), doorlock.id, false);
    expect(other.request).toBeNull();
    expect(other.state).toBe(run.state);
  });

  it("成功时只落地服务端返回的发现，并结束在途请求", () => {
    const run = pending();
    const next = settlePropInspect(
      run.state, run.request, { ok: true, facts: ["工作证上写着周文英", " ", 42 as unknown as string] }, context(),
    );
    expect(next.phase).toBe("found");
    expect(next.facts).toEqual(["工作证上写着周文英"]);
    expect(next.error).toBe("");
    expect(next.requestId).toBe(0);
  });

  it("成功后再点同一个道具不重复请求；点另一个道具才开始新的检查", () => {
    const after = found();
    const same = beginPropInspect(after, context(), stretcher.id, false);
    expect(same.request).toBeNull();
    expect(same.state.facts).toEqual(["服务端发现"]);
    const other = beginPropInspect(after, context(), doorlock.id, false);
    expect(other.request?.propId).toBe("lib_doorlock");
    expect(other.state.phase).toBe("pending");
    expect(other.state.facts).toEqual([]);
  });

  it("失败保留可重试提示；同一道具再次开始即重试并分配新请求号", () => {
    const run = pending();
    const failed = settlePropInspect(run.state, run.request, { ok: false, error: "这个地点当前无法查看该线索。" }, context());
    expect(failed.phase).toBe("failed");
    expect(failed.error).toBe("这个地点当前无法查看该线索。");
    expect(failed.facts).toEqual([]);
    expect(failed.requestId).toBe(0);

    expect(beginPropInspect(failed, context(), stretcher.id, true).request).toBeNull();
    const retried = beginPropInspect(failed, context(), stretcher.id, false);
    expect(retried.request?.propId).toBe(stretcher.id);
    expect(retried.request?.id).toBe(run.request.id + 1);
    expect(retried.state.phase).toBe("pending");
    expect(retried.state.error).toBe("");
  });

  it("失败没有错误文案时给出默认重试提示", () => {
    const run = pending();
    const failed = settlePropInspect(run.state, run.request, { ok: false }, context());
    expect(failed.phase).toBe("failed");
    expect(failed.error).toBe("检查没有成功，请再试一次。");
  });

  it("被其他写操作占用（skipped）不伪装成失败，也不留下 pending", () => {
    const run = pending();
    const next = settlePropInspect(run.state, run.request, { skipped: true }, context());
    expect(next.phase).toBe("idle");
    expect(next.propId).toBeNull();
    expect(next.error).toBe("");
  });

  it("迟到的旧请求号不能覆盖已经落地的结果", () => {
    const run = pending();
    const done = settlePropInspect(run.state, run.request, { ok: true, facts: ["第一次"] }, context());
    const late = settlePropInspect(done, run.request, { ok: false, error: "迟到失败" }, context());
    expect(late).toBe(done);
  });

  it("收起只清当前提示，不改变场景上下文", () => {
    const after = found();
    const dismissed = dismissPropInspect(after, context());
    expect(dismissed.phase).toBe("idle");
    expect(dismissed.propId).toBeNull();
    expect(dismissed.facts).toEqual([]);
    expect(dismissed.context).toBe(context());
    expect(dismissed.nextId).toBe(after.nextId);
  });

  it("请求还在途时不收起", () => {
    const run = pending();
    expect(dismissPropInspect(run.state, context())).toBe(run.state);
  });
});

describe("场景切换与异步串场", () => {
  it("离开场景立即清空旧发现，再回来也不会复活", () => {
    const after = found();
    const left = syncPropInspectContext(after, context({ interiorId: null, locId: null }));
    expect(left.phase).toBe("idle");
    expect(left.facts).toEqual([]);
    expect(left.propId).toBeNull();
    const back = syncPropInspectContext(left, context());
    expect(back.phase).toBe("idle");
    expect(back.facts).toEqual([]);
  });

  it("换房/换步骤同样清空", () => {
    const after = found();
    expect(syncPropInspectContext(after, context({ roomId: "room_b" })).phase).toBe("idle");
    expect(syncPropInspectContext(after, context({ step: "t2" })).phase).toBe("idle");
  });

  it("旧场景迟到的成功响应不会显示到新场景", () => {
    const run = pending();
    const moved = syncPropInspectContext(run.state, context({ interiorId: null, locId: null }));
    const late = settlePropInspect(moved, run.request, { ok: true, facts: ["旧房间的秘密"] }, context({ interiorId: null, locId: null }));
    expect(late.phase).toBe("idle");
    expect(late.facts).toEqual([]);
    expect(late.propId).toBeNull();
  });

  it("旧场景迟到响应不会覆盖新场景正在进行的检查", () => {
    const oldRun = pending();
    const newCtx = context({ roomId: "room_b", actorId: "plr_b" });
    const moved = syncPropInspectContext(oldRun.state, newCtx);
    const newStarted = beginPropInspect(moved, newCtx, doorlock.id, false);
    expect(newStarted.request).not.toBeNull();
    const late = settlePropInspect(newStarted.state, oldRun.request, { ok: true, facts: ["旧房间的秘密"] }, newCtx);
    expect(late.phase).toBe("pending");
    expect(late.propId).toBe(doorlock.id);
    expect(late.facts).toEqual([]);
    expect(late.requestId).toBe(newStarted.request!.id);
  });

  it("新场景的失败提示不会被旧场景的迟到响应清掉", () => {
    const oldRun = pending();
    const newCtx = context({ interiorId: "loc_canteen", locId: "loc_canteen" });
    const newStarted = beginPropInspect(syncPropInspectContext(oldRun.state, newCtx), newCtx, "can_tray", false);
    const failed = settlePropInspect(newStarted.state, newStarted.request!, { ok: false, error: "新场景失败" }, newCtx);
    const late = settlePropInspect(failed, oldRun.request, { ok: true, facts: ["旧"] }, newCtx);
    expect(late.phase).toBe("failed");
    expect(late.error).toBe("新场景失败");
    expect(late.facts).toEqual([]);
  });
});

describe("placePropFeedback", () => {
  const base = { width: 240, height: 160, viewportWidth: 464, viewportHeight: 324 };

  it("空间足够时放在道具上方并水平居中", () => {
    expect(placePropFeedback({ ...base, x: 240, y: 240 })).toEqual({ left: 120, top: 52 });
  });

  it("上方放不下、下方放得下时放到道具下方", () => {
    expect(placePropFeedback({ ...base, x: 240, y: 120 })).toEqual({ left: 120, top: 148 });
  });

  it("上下都放不下时夹在视口内且不越过底部", () => {
    const placed = placePropFeedback({ ...base, x: 240, y: 170 });
    expect(placed.left).toBe(120);
    expect(placed.top).toBe(154);
    expect(placed.top + base.height).toBeLessThanOrEqual(base.viewportHeight - 10);
  });

  it("道具靠近左右边缘时把卡片夹回视口内", () => {
    expect(placePropFeedback({ ...base, x: 20, y: 240 }).left).toBe(10);
    expect(placePropFeedback({ ...base, x: 450, y: 240 }).left).toBe(464 - 10 - 240);
  });
});

describe("道具列表与发现的来源边界", () => {
  it("同一室内多个道具按当前任务顺序展示，发现文本只能来自 settle 的响应", () => {
    const props = inspectablePropsAt([stretcher, keyboard, doorlock], "loc_library");
    expect(props.map((p) => p.name)).toEqual(["担架", "钥匙板", "闭架库门锁"]);
    const before = createPropInspectState();
    expect(before.facts).toEqual([]);
    const run = pending(doorlock.id);
    expect(run.state.facts).toEqual([]);
    const after = settlePropInspect(run.state, run.request, { ok: true, facts: ["锁孔里有新鲜黄铜划痕"] }, context());
    expect(after.facts).toEqual(["锁孔里有新鲜黄铜划痕"]);
  });
});
