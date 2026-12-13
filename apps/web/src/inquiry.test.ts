import { expect, it } from "vitest";
import { nextInquiry, verifyAttempt } from "./inquiry.ts";

it("只把同目标同一步的定向原话交给核对器，保留否定和更正顺序", () => {
  const view = { step: "t3", verify: { ready: true, target: "ma", missing: [] } };
  const first = { mode: "addressed", target: "ma", content: "你借了我的卡？" };
  const prior = nextInquiry(view, first);
  const correction = { ...first, content: "不对，没借过。" };
  expect(nextInquiry(view, correction, prior)?.text).toBe("你借了我的卡？\n不对，没借过。");
  expect(nextInquiry({ ...view, step: "t4" }, correction, prior)?.text).toBe(correction.content);
  expect(nextInquiry(view, { ...first, mode: "whisper" }, prior)).toBeUndefined();
  expect(nextInquiry(view, { ...first, target: "lin" }, prior)).toBeUndefined();
  expect(nextInquiry({ ...view, verify: { ...view.verify, ready: false } }, first)).toBeUndefined();
});

it("失败重试复用同一请求 ID，步骤/对象/文本变化才换新 ID", () => {
  let n = 0;
  const makeId = () => `id_${++n}`;
  const key = "t3\u0000ma\u0000你借了我的卡？";
  const first = verifyAttempt(undefined, key, makeId);
  expect(first).toEqual({ key, id: "id_1" });
  // 相同内容重试：复用（服务端按 ID 命中已完成判定，不重复调判定）。
  expect(verifyAttempt(first, key, makeId)).toBe(first);
  expect(n).toBe(1);
  // 内容变化：换新 ID，避免被服务端判“同 ID 不同输入”冲突。
  const changed = verifyAttempt(first, "t3\u0000ma\u0000另一句", makeId);
  expect(changed.id).toBe("id_2");
  expect(verifyAttempt(changed, "t4\u0000ma\u0000另一句", makeId).id).toBe("id_3");
  expect(n).toBe(3);
});
