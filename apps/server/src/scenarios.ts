/**
 * 开局剧本与 NPC 公开档案 —— 内容数据（content/scenarios/*.json），不是代码。
 *
 * 为什么放 content：开局文案/身份/NPC 档案都是"内容"，改它们不该动前端代码（AGENTS I3 / issue #3）。
 * 文件缺失或校验失败时降级为空表：前端显示「无预设开局」，但不能因为内容文件坏了把服务拖死。
 *
 * 建议项形状（issue #139）：`{text, kind}` 为权威，kind 枚举与 candidates.ts 一致；
 * 旧字符串仍可解析（z.union），下发时回填 kind:'action'，前端不再靠中文前缀猜。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/** 展示层候选分组；action 承担"其他/查看"桶（与前端 CANDIDATE_KINDS 一致） */
export const SUGGESTION_KINDS = ["move", "talk", "action"] as const;
export const SuggestionSchema = z.union([
  z.object({ text: z.string().min(1), kind: z.enum(SUGGESTION_KINDS) }),
  z.string().min(1), // 兼容旧内容文件：没有 kind 时下发时归一化为 action
]);
export type SuggestionInput = z.infer<typeof SuggestionSchema>;

/** 开局身份卡：只写玩家此刻知道的自己，不写世界观/凶手 */
export const BriefingSchema = z.object({
  identity: z.string().min(1),
  situation: z.string().min(1),
  objective: z.string().min(1),
});
export type Briefing = z.infer<typeof BriefingSchema>;

/**
 * 任务索引的一条。任务只描述"玩家可做的一个动作"，不写幕后真相；
 * doneOnTalk / doneAtLoc 是完成条件，doneKeywords 防止点开 NPC 或路过就完成。
 */
export const TaskSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  detail: z.string().min(1),
  location: z.string().min(1),
  reason: z.string().min(1),
  /** 当前行动已知线索（展示用，不直接给答案） */
  clue: z.string().min(1).max(300).optional(),
  /** 临时事实门：每一组至少命中一个词，全部组命中才推进 */
  gateGroups: z.array(z.array(z.string().min(1)).min(1)).max(4).optional(),
  /** 地点/对象都对、但事实没说全时给玩家的提示 */
  failHint: z.string().min(1).max(200).optional(),
  /** 临时版：命中事实门后由本地显示的 NPC 确定回答，避免 LLM 与案情冲突 */
  gateReply: z.string().min(1).max(300).optional(),
  /** 最终选择：按命中词给不同的收束文本 */
  choiceReplies: z.array(z.object({
    match: z.array(z.string().min(1)).min(1).max(8),
    reply: z.string().min(1).max(300),
  })).max(6).optional(),
  doneOnTalk: z.string().min(1).optional(),
  doneAtLoc: z.string().min(1).optional(),
  /** 室内剧情道具：必须在它附近（例如担架） */
  doneNearProp: z.string().min(1).optional(),
  doneKeywords: z.array(z.string().min(1)).max(16).optional(),
  /** 玩家没说动作时补上的具体动作（例如把书放到台面上） */
  actionCue: z.string().min(1).max(200).optional(),
  /** 完成时给玩家看的具体发现；不经过 LLM，保证离线也能读到案情 */
  reveal: z.string().min(1).max(300).optional(),
});
export type Task = z.infer<typeof TaskSchema>;

/** HTTP 对外形状：字符串已被归一化，kind 必有 */
export interface Suggestion {
  text: string;
  kind: (typeof SUGGESTION_KINDS)[number];
}

/** 归一化旧字符串：不做中文前缀推断，统一落到 action */
export function normalizeSuggestion(input: SuggestionInput): Suggestion {
  return typeof input === "string" ? { text: input, kind: "action" } : input;
}

export const ScenarioSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** 一句话身份，显示在剧情页与图鉴页头 */
  role: z.string().min(1),
  /** 一句话诱惑（标题页卡片上的副标题） */
  tagline: z.string(),
  /** 开场正文，按段落 */
  opening: z.array(z.string().min(1)).min(1),
  /** 第一条建议行动 */
  hint: z.string(),
  /** 开局的快捷行动建议（可选）：缺省时前端退回 hint；旧字符串自动补齐 kind */
  suggestions: z.array(SuggestionSchema).optional(),
  /** 开局身份卡（可选）：身份 / 处境 / 当前目标，显示给玩家而不是塞进世界观 */
  briefing: BriefingSchema.optional(),
  /** 任务索引（可选）：一条只对应一个动作，前端只露当前 + 下一件 */
  tasks: z.array(TaskSchema).max(20).optional(),
});
export type ScenarioRaw = z.infer<typeof ScenarioSchema>;
/** 对外下发的场景：suggestions 的 kind 已补齐 */
export interface Scenario {
  id: string;
  name: string;
  role: string;
  tagline: string;
  opening: string[];
  hint: string;
  suggestions?: Suggestion[];
  briefing?: Briefing;
  tasks?: Task[];
}

/** 归一化整个 catalog：保留可选字段语义，旧字符串在出口补齐 kind */
export function normalizeScenario(raw: ScenarioRaw): Scenario {
  const { id, name, role, tagline, opening, hint, suggestions, briefing, tasks } = raw;
  return {
    id, name, role, tagline, opening, hint,
    ...(suggestions !== undefined ? { suggestions: suggestions.map(normalizeSuggestion) } : {}),
    ...(briefing !== undefined ? { briefing } : {}),
    ...(tasks !== undefined ? { tasks } : {}),
  };
}

/** 图鉴用的公开人物档案；id 与房间内 npc 实体 id 对齐 */
export const NpcProfileSchema = z.object({
  id: z.string().min(1),
  role: z.string(),
  traits: z.array(z.string()),
  line: z.string(),
  /** 大地图头顶气泡的一句台词（可选）：够读出这个人此刻的态度 */
  mutter: z.string().optional(),
  /**
   * 外貌描述（可选）：玩家还不知道名字时，地图/对话里的占位名用它
   * （"穿白衬衫、袖口别着校徽的男生"）。只允许写外观，不要写身份/姓名，否则等于泄露档案。
   */
  appearance: z.string().optional(),
  /**
   * 开局私有记忆（可选）：只进 NPC 提示词，不通过 /scenarios 或图鉴下发。
   * 用来把"谁是古籍部老师/谁管钥匙"这类身份事实钉住，防止模型临场编名字。
   */
  memory: z.string().min(1).max(400).optional(),
});
export type NpcProfile = z.infer<typeof NpcProfileSchema>;

/**
 * `GET /api/v1/scenarios` 对外只暴露公开字段（地图气泡/占位名够用，issue #54）。
 * 完整档案（role/traits/line/mutter）只在房间图鉴 `/gallery` 且 met=true 时下发。
 */
export interface PublicNpcEntry {
  id: string;
  appearance?: string;
}

/** 下发前收窄为公开字段：绝不把角色档案带出这个全局公开端点 */
export function toPublicNpcEntries(npcs: NpcProfile[]): PublicNpcEntry[] {
  return npcs.map((npc: NpcProfile) => ({
    id: npc.id,
    ...(npc.appearance !== undefined ? { appearance: npc.appearance } : {}),
  }));
}

export interface ScenarioCatalog {
  openings: Scenario[];
  npcs: NpcProfile[];
}

export const EMPTY_SCENARIOS: ScenarioCatalog = { openings: [], npcs: [] };

/** npcId → 外貌描述（未认识时的占位名用；缺省则由视图层退回「第N位陌生的同学」） */
export function appearanceById(catalog: ScenarioCatalog): Map<string, string> {
  const map = new Map<string, string>();
  for (const npc of catalog.npcs) {
    const text = npc.appearance?.trim();
    if (text) map.set(npc.id, text);
  }
  return map;
}

/** 可选 JSON：不存在/解析失败都当"没有"（与 bootstrap 的 readOptionalJson 同口径） */
async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 读 <contentDir>/scenarios/{openings,npcs}.json。
 * 校验失败不抛错（内容坏了只是没预设，服务仍然可玩），但要在日志里留下原因。
 */
export async function loadScenarios(dir: string): Promise<ScenarioCatalog> {
  const [openingsRaw, npcsRaw] = await Promise.all([
    readJson(path.join(dir, "openings.json")),
    readJson(path.join(dir, "npcs.json")),
  ]);
  const openings = z.array(ScenarioSchema).safeParse(openingsRaw);
  const npcs = z.array(NpcProfileSchema).safeParse(npcsRaw);
  if (!openings.success) console.warn(`[scenarios] openings.json 校验失败，降级为空：${openings.error.message}`);
  if (!npcs.success) console.warn(`[scenarios] npcs.json 校验失败，降级为空：${npcs.error.message}`);
  return {
    openings: openings.success ? openings.data.map(normalizeScenario) : [],
    npcs: npcs.success ? npcs.data : [],
  };
}
