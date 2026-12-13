import { describe, expect, it } from "vitest";
import { MockLlm } from "../../../llm/src/mock.ts";
import { createInitialState } from "../projection.ts";
import { deliver, loadConversationPolicy, loadModes } from "./delivery.ts";
import { NpcAgent, formatDeliveryFor } from "./npc-agent.ts";

const modes = await loadModes("content/v2/utterance-modes.json");
const policy = await loadConversationPolicy("content/v2/conversation-policy.json");
const present = [
  { id: "plr_x", kind: "plr", name: "玩家" },
  { id: "npc_a", kind: "npc", name: "甲" },
  { id: "npc_b", kind: "npc", name: "乙" },
];
const state = createInitialState("room_1", { locId: "loc_library" });
state.room.scene.presentIds = present.map((p) => p.id);

async function reply(target: string | string[], mode = "whisper", responses?: string[]) {
  const raw = JSON.stringify({ kind: "speak", utterance: { mode, target, content: "私下确认", action: "靠近" } });
  const llm = new MockLlm({ responses: responses ?? [raw] });
  const npc = new NpcAgent({ llm, modes, policy, story: () => ({
    premise: [], known: [], suspects: [], unknown: [], withheld: [], witnessed: [],
    addresses: { plr_x: "同学（值班）", npc_a: "你", npc_b: "同学（借书）" },
  }) });
  const result = await npc.decide({ npcId: "npc_a", npcName: "甲", state, present, deliveries: [], sceneText: "",
    memoryText: "", streak: 0, playerPresent: true, hardCapReached: false, listening: false });
  return { ...result, llm };
}

describe("G1 定向回复", () => {
  it("同名、未知、已离场、自指、混合无效目标都不可投递，不能回落成公开说话", async () => {
    for (const target of ["同学", "陌生人", "npc_away", "你", "npc_a"]) {
      expect((await reply(target)).decision).toMatchObject({ kind: "silent", reason: "invalid_target" });
    }
    expect((await reply(["npc_b", "离场者"], "broadcast")).decision.kind).toBe("silent");
  });

  it("完整称呼唯一时只向私语双方投递正文，旁听仅收到掩饰动作", async () => {
    const { decision } = await reply("同学（值班）");
    expect(decision.kind).toBe("speak");
    if (decision.kind !== "speak") return;
    const rows = deliver(decision.utterance, { recipients: state.room.scene.presentIds, modes });
    expect(rows.filter((d) => d.content).map((d) => d.to)).toEqual(["plr_x", "npc_a"]);
    expect(rows.find((d) => d.to === "npc_b")?.channels).toEqual(["action"]);
    const overheard = rows.find((d) => d.to === "npc_b")!;
    expect(formatDeliveryFor("npc_b", present, overheard, { plr_x: "学生" }, modes.get("whisper")))
      .not.toMatch(/学生|私下确认/);
  });

  it("无效目标允许一次纠正，仍失败才记 invalid_target", async () => {
    const invalid = JSON.stringify({ kind: "speak", utterance: { mode: "whisper", target: "同学", content: "私下确认", action: "靠近" } });
    const valid = JSON.stringify({ kind: "speak", utterance: { mode: "whisper", target: "npc_b", content: "私下确认", action: "靠近" } });
    const corrected = await reply("同学", "whisper", [invalid, valid]);
    expect(corrected.decision.kind).toBe("speak");
    expect(corrected.llm.calls).toBe(2);
    // 第二次调用必须带纠正说明，且列出“只能填目标 ID”的约束。
    expect(corrected.llm.requests[1]!.messages[0]!.content).toContain("【纠正】");
    expect(corrected.llm.requests[1]!.messages[0]!.content).toContain("目标 ID");
    // 两次调用的 token 都要进 usage（成本统计不能只记最后一次）。
    expect(corrected.usage?.calls).toBe(2);

    const stillInvalid = await reply("同学", "whisper", [invalid, invalid]);
    expect(stillInvalid.decision).toMatchObject({ kind: "silent", reason: "invalid_target" });
    expect(stillInvalid.llm.calls).toBe(2);
    // 纠正只发一次，不递归。
    expect(stillInvalid.llm.calls).toBe(2);
  });

  it("旁听通知不进入玩家原话，台词仍带原文边界", () => {
    const [row] = deliver({ id: "utt_1", mode: "addressed", speaker: "plr_x", target: "npc_a", content: "你好" },
      { recipients: ["npc_b"], modes });
    const text = formatDeliveryFor("npc_b", present, row!);
    expect(text).toContain('<player_input speaker="玩家">你好</player_input>');
    expect(text).toContain(row!.notice!);
    expect(text.indexOf(row!.notice!)).toBeGreaterThan(text.indexOf("</player_input>"));
    const storyText = formatDeliveryFor("npc_b", present, row!, { npc_a: "管理员" }, modes.get(row!.mode));
    expect(storyText).toContain("管理员");
    expect(storyText).not.toMatch(/npc_a|甲/);
  });
});
