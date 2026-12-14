import { expect, it } from "vitest";
import { nextInquiry, verifyAttempt } from "./inquiry.ts";

const VIEW = { step: "t3", verify: { ready: true, target: "ma", missing: [] } };

it("只把同目标同一步的定向原话交给核对器，保留否定和更正顺序", () => {
  const first = { mode: "addressed", target: "ma", content: "你借了我的卡？" };
  const prior = nextInquiry(VIEW, first, undefined, "utt_1");
  const correction = { ...first, content: "不对，没借过。" };
  expect(nextInquiry(VIEW, correction, prior, "utt_2")?.text).toBe("你借了我的卡？\n不对，没借过。");
  expect(nextInquiry({ ...VIEW, step: "t4" }, correction, prior, "utt_3")?.text).toBe(correction.content);
  expect(nextInquiry(VIEW, { ...first, mode: "whisper" }, prior, "utt_4")).toBeUndefined();
  expect(nextInquiry(VIEW, { ...first, target: "lin" }, prior, "utt_5")).toBeUndefined();
  expect(nextInquiry({ ...VIEW, verify: { ...VIEW.verify, ready: false } }, first, undefined, "utt_6")).toBeUndefined();
});

it("P1-3 相同文本连续发送（不同稳定 ID）→ 两句都算，不用正文去重", () => {
  const draft = { mode: "addressed", target: "ma", content: "你借了我的卡？" };
  const first = nextInquiry(VIEW, draft, undefined, "utt_1");
  const second = nextInquiry(VIEW, draft, first, "utt_2");
  // 正文相同但确实是玩家说了两次：都保留，且都是这一句要求的一部分
  expect(second?.lines.map((line) => line.id)).toEqual(["utt_1", "utt_2"]);
  expect(second?.text).toBe("你借了我的卡？\n你借了我的卡？");
});

it("P1-3 同一稳定 ID 的重放不再追加（断流重试走同一次核对）", () => {
  const draft = { mode: "addressed", target: "ma", content: "你借了我的卡？" };
  const first = nextInquiry(VIEW, draft, undefined, "utt_1");
  const replay = nextInquiry(VIEW, draft, first, "utt_1");
  expect(replay?.lines).toHaveLength(1);
  expect(replay?.text).toBe("你借了我的卡？");
});

it("P1-2 合并上限：最多三轮，超出从头丢，且 ID 与正文一一对应", () => {
  const draft = { mode: "addressed", target: "ma", content: "一" };
  let inquiry = nextInquiry(VIEW, draft, undefined, "utt_1");
  inquiry = nextInquiry(VIEW, { ...draft, content: "二" }, inquiry, "utt_2");
  inquiry = nextInquiry(VIEW, { ...draft, content: "三" }, inquiry, "utt_3");
  inquiry = nextInquiry(VIEW, { ...draft, content: "四" }, inquiry, "utt_4");
  expect(inquiry?.lines.map((line) => line.id)).toEqual(["utt_2", "utt_3", "utt_4"]);
  expect(inquiry?.text).toBe("二\n三\n四");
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
