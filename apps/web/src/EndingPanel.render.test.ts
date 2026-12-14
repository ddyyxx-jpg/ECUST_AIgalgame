import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import EndingPanel, { EndingPanelView } from "./EndingPanel.tsx";
import type { EndingChoice } from "./story-api.ts";
import type { EndingCard } from "./ending-flow.ts";

const CHOICES: EndingChoice[] = [
  { id: "police", label: "样例选项一", confirm: "确认样例一？" },
  { id: "principal", label: "样例选项二", confirm: "确认样例二？" },
  { id: "broker", label: "样例选项三", confirm: "确认样例三？" },
  { id: "keep", label: "样例选项四", confirm: "确认样例四？" },
];

function renderView(overrides: Partial<Parameters<typeof EndingPanelView>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(EndingPanelView, {
      choices: CHOICES,
      selected: null,
      submitting: false,
      disabled: false,
      achievement: null,
      onSelect: () => undefined,
      onConfirm: () => undefined,
      onCancel: () => undefined,
      ...overrides,
    }),
  );
}

const occurrences = (html: string, text: string) => html.split(text).length - 1;

describe("EndingPanel 结局选择、确认与回看（issue #181）", () => {
  it("未选择时只列出服务端下发的四个选项，不提前显示任何 confirm", () => {
    const html = renderView();
    expect(html).toContain('class="ending-panel"');
    expect(html).toContain('aria-label="结局选择"');
    for (const choice of CHOICES) {
      expect(occurrences(html, choice.label)).toBe(1);
      expect(html).not.toContain(choice.confirm);
    }
    expect(occurrences(html, 'class="btn ending-option"')).toBe(4);
    expect(html).not.toContain("ending-confirm");
    expect(html).not.toContain('aria-pressed="true"');
  });

  it("四个选项各自选中时只显示自己的 confirm，并标记选中态", () => {
    for (const choice of CHOICES) {
      const html = renderView({ selected: choice.id });
      expect(html).toContain(choice.confirm);
      for (const other of CHOICES) {
        if (other.id !== choice.id) expect(html).not.toContain(other.confirm);
      }
      expect(html).toContain('aria-label="确认结局"');
      expect(html).toContain("ending-option active");
      expect(html).toContain("确认提交");
      expect(html).toContain("取消");
      expect(occurrences(html, 'aria-pressed="true"')).toBe(1);
    }
  });

  it("取消后没有确认区；等待提交时所有结局操作都禁用", () => {
    expect(renderView({ selected: null })).not.toContain("ending-confirm");
    const submitting = renderView({ selected: "keep", submitting: true });
    expect(submitting).toContain("正在提交…");
    expect(submitting).toContain("disabled");
    expect(occurrences(submitting, "disabled")).toBeGreaterThanOrEqual(3);
    expect(submitting).not.toContain("确认提交");
  });

  it("成功收尾卡使用 label 与 reply，不混入其他选项", () => {
    const achievement: EndingCard = { label: "样例结局名", reply: "样例响应正文", restored: false };
    const html = renderView({ achievement });
    expect(html).toContain("ending-finale");
    expect(html).toContain('data-restored="false"');
    expect(html).toContain("样例结局名");
    expect(html).toContain("样例响应正文");
    expect(html).toContain("结局");
    for (const choice of CHOICES) {
      expect(html).not.toContain(choice.label);
      expect(html).not.toContain(choice.confirm);
    }
    expect(html).not.toContain("ending-confirm");
  });

  it("刷新后的回看只显示已有记录正文，不补写结局标签或其他选项", () => {
    const achievement: EndingCard = { label: null, reply: "样例已有记录", restored: true };
    const html = renderView({ achievement });
    expect(html).toContain("ending-finale");
    expect(html).toContain('data-restored="true"');
    expect(html).toContain("已达成结局");
    expect(html).toContain("样例已有记录");
    expect(html).not.toContain("<h3>");
    for (const choice of CHOICES) expect(html).not.toContain(choice.label);
    expect(html).not.toContain("ending-option");
  });

  it("服务端没给选项且尚未达成时不渲染；默认组件在未选择时也不展示确认", () => {
    expect(renderView({ choices: [] })).toBe("");
    const html = renderToStaticMarkup(
      createElement(EndingPanel, {
        choices: CHOICES,
        achievement: null,
        disabled: false,
        onEnding: async () => undefined,
      }),
    );
    expect(html).toContain("ending-options");
    expect(html).not.toContain("ending-confirm");
    expect(html).not.toContain("确认提交");
  });
});
