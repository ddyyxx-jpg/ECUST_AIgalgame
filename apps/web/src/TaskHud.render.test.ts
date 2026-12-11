import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import TaskHud from "./TaskHud.tsx";
import type { Task } from "./scenarios.ts";

const tasks: Task[] = [
  { id: "t1", title: "看工作证", detail: "看清姓名", location: "闭架库", reason: "先知道她是谁", doneAtLoc: "loc_library", doneKeywords: ["工作证"] },
  { id: "t2", title: "问钥匙", detail: "问老馆员", location: "流通台", reason: "门没有被撬", doneAtLoc: "loc_library", doneOnTalk: "npc_lin", doneKeywords: ["钥匙"] },
  { id: "t3", title: "看监控", detail: "看录像", location: "监控室", reason: "谁进过闭架库", doneAtLoc: "loc_library", doneKeywords: ["监控"] },
];

describe("TaskHud", () => {
  it("只露当前和下一件，不把整条任务链铺开", () => {
    const html = renderToStaticMarkup(
      createElement(TaskHud, { tasks, done: [], open: true, notice: null, reveal: null, onToggle: () => undefined }),
    );
    expect(html).toContain("看工作证");
    expect(html).toContain("问钥匙");
    expect(html).not.toContain("看监控");
    expect(html).toContain("0/3");
    expect(html).toContain("还剩 3 个");
  });

  it("收起后只留 HUD 按钮，不显示任务正文", () => {
    const html = renderToStaticMarkup(
      createElement(TaskHud, { tasks, done: ["t1"], open: false, notice: null, reveal: null, onToggle: () => undefined }),
    );
    expect(html).toContain("1/3");
    expect(html).not.toContain("问钥匙");
  });
});
