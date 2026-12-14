import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import InvestigationHud from "./InvestigationHud.tsx";
import type { Investigation } from "./story-api.ts";

function makeView(overrides: Partial<Investigation> = {}): Investigation {
  return {
    step: "t4",
    completed: 3,
    total: 15,
    briefing: {
      identity: "样例身份（脱敏）",
      situation: "样例背景（脱敏）",
      objective: "样例目标（脱敏）",
    },
    current: {
      title: "样例步骤 4",
      detail: "样例细节（脱敏）",
      location: "样例地点（脱敏）",
      locId: "sample_loc",
      clue: "样例提示（脱敏）",
      props: [],
    },
    evidence: [],
    verify: null,
    endings: [],
    journal: ["样例记录 1", "样例记录 2", "样例记录 3"],
    ...overrides,
  };
}

const render = (view: Investigation) => renderToStaticMarkup(createElement(InvestigationHud, { view }));
const occurrences = (html: string, text: string) => html.split(text).length - 1;

describe("InvestigationHud 调查手记回看（issue #171）", () => {
  it("空手记：给出空态标记，不伪造最新/更早记录", () => {
    const html = render(makeView({ completed: 0, journal: [] }));
    expect(html).toContain('class="investigation-hud"');
    expect(html).toContain("investigation-empty");
    expect(html).not.toContain("investigation-earlier");
    // 只有「最新记录」容器，不产生任何记录条目。
    expect(html).toContain("最新记录");
    expect(html).not.toContain("class=\"investigation-entry\"");
    expect(html).toContain("0/15");
  });

  it("进行中：目标/地点/提示、最新与更早分开渲染，进度原样取自视图", () => {
    const view = makeView();
    const html = render(view);
    expect(html).toContain("目标");
    expect(html).toContain("地点");
    expect(html).toContain("提示");
    expect(html).toContain("样例目标（脱敏）");
    expect(html).toContain("样例地点（脱敏）");
    expect(html).toContain("样例提示（脱敏）");
    // 进度只照抄视图，不按手记条数推断。
    expect(html).toContain("3/15");
    expect(html).not.toContain("3/3");

    expect(html).toContain("最新记录");
    expect(html).toContain("更早记录（2）");
    // 最新是 journal 末条且不在更早列表里；更早是前缀两条。
    const latestIndex = html.indexOf("样例记录 3");
    const earlierListIndex = html.indexOf("investigation-earlier");
    expect(latestIndex).toBeGreaterThan(-1);
    expect(html.indexOf("样例记录 1")).toBeGreaterThan(earlierListIndex);
    expect(html.indexOf("样例记录 2")).toBeGreaterThan(earlierListIndex);
    // 每条记录只出现一次（不复制到多个区块）。
    for (const entry of view.journal) expect(occurrences(html, entry)).toBe(1);
  });

  it("长记录：超过阈值的条目用 details 折叠，展开后全文完整可读", () => {
    const longText = "样例长记录".repeat(40); // 200 字
    const view = makeView({ journal: ["样例短记录", longText] });
    const html = render(view);
    // 长记录落在可展开容器里，且全文只出现一次。
    expect(html).toContain("investigation-entry-more");
    expect(html).toContain("展开全文");
    expect(html).toContain(longText);
    expect(occurrences(html, longText)).toBe(1);
    // 短记录不折叠。
    expect(html).toContain('class="investigation-entry"');
    expect(html).not.toContain(`<summary>展开全文（共 ${"样例短记录".length} 字）</summary>`);
  });

  it("结束态：保留完整手记，末条只渲染一次，不出现进行中字段", () => {
    const journal = [...Array.from({ length: 12 }, (_, i) => `样例已揭示-${String(i + 1).padStart(2, "0")}`), "样例结语"];
    const view = makeView({ step: "end_sample", completed: 15, current: null, journal, verify: null });
    const html = render(view);
    expect(html).toContain("调查结束");
    expect(html).toContain("15/15");
    expect(html).toContain("investigation-hud-ended");
    expect(html).not.toContain("investigation-fields");
    expect(html).not.toContain("样例地点（脱敏）");
    // 旧实现会把末条手记在列表外再渲染一次；现在只出现一次。
    expect(occurrences(html, "样例结语")).toBe(1);
    for (const entry of journal) expect(occurrences(html, entry)).toBe(1);
  });

  it("重复渲染同一视图不产生重复条目", () => {
    const view = makeView({ journal: ["样例记录 1", "样例记录 2", "样例记录 3"] });
    const first = render(view);
    const second = render(view);
    expect(second).toBe(first);
    for (const entry of view.journal) expect(occurrences(second, entry)).toBe(1);
    expect(second).not.toContain("样例记录 1".repeat(2));
  });

  it("切换房间：新视图不残留上一间的手记与步骤", () => {
    const roomA = makeView({
      step: "a_t2",
      current: { ...makeView().current!, title: "A 房间步骤" },
      journal: ["A 房间旧记录"],
    });
    const roomB = makeView({
      step: "b_t1",
      completed: 0,
      current: { ...makeView().current!, title: "B 房间步骤", location: "B 房间地点" },
      journal: [],
    });
    render(roomA); // 上一间已渲染过，组件只吃 props，不应缓存。
    const html = render(roomB);
    expect(html).toContain("B 房间步骤");
    expect(html).toContain("还没有记录");
    expect(html).not.toContain("A 房间旧记录");
    expect(html).not.toContain("A 房间步骤");
  });
});
