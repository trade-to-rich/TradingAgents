// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 从已经跑完的会话里，找出「反复出现、却还没有 skill 覆盖」的调用流程，生成候选 SKILL.md，
 * 由人改写、审批后才进入 `skills/` 生效。参考 Hermes 的技能沉淀闭环，但把「自动生效」换成了「人工放行」。
 *
 * ── 原料 ──
 * 会话文件里的 tool.called 事件（调用树就是从同一份事件建的）。只看答完的轮次（completed / capped），
 * 失败或取消的轮次里跑过的流程不算——没跑出答案的流程不值得沉淀。
 *
 * ── 怎么算「同一个流程」 ──
 * 每个 agent 运行取它调过的数据 / 计算类工具集合，按「agent + 工具组合」统计在多少个不同轮次里出现过（支持度），
 * 只保留最大频繁项集（详见 minePatterns）。加载过 skill 的轮次不算：那说明已经有 skill 管这件事了。
 *
 * ── 三条安全纪律 ──
 * 1. 只抽结构不抽内容：签名只有工具名和参数的「键」，不带参数值、不带工具返回的任何文字。
 *    工具结果里有新闻、财报原文，把它们写进 skill 等于把外部文字变成长期生效的指令（注入）。
 * 2. 不许和内置 skill 同名：home 下的 skill 优先级最高，同名会把内置的整份顶掉。
 * 3. 必须有人改过才能放行：模板里的 TODO(review) 没改完、或按内置标准校验不过，approve 一律拒绝。
 *    「什么时候用、答之前要核对什么」只有人能写对；挖出来的只是「怎么调」。
 *
 * ── 没做的 ──
 * 放行前的回归评测还没自动化：approve 只做格式与安全检查，效果要人拿几道题对比着看。
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { parseSkill } from "../agents/skill-file.js";
import { LogWriter, readLog, writePrivate } from "../store/index.js";

export const SKILL_MINING = {
  minSteps: 3,
  maxSteps: 6,
  /** 一个运行最多看几个工具来枚举子集（2^10 = 1024 个，够用也不会炸）。 */
  maxTools: 10,
  /** 至少在几个不同轮次里出现过：少于 3 次可能只是某个问题的特例。 */
  minSupport: 3,
  /** 一次最多提几个候选：人审得过来才有意义。 */
  maxCandidates: 5,
} as const;

/** 候选目录与账本，都在 home 下。 */
export const CANDIDATES_DIR = "skill-candidates";
export const LEDGER_FILE = "skill-ledger.jsonl";
const TODO = "TODO(review)";
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** 放行前的启发式拦截：skill 正文里不该出现外链或「忽略之前的指令」这类话。只是兜底，不是完整的注入检测。 */
const SUSPICIOUS = [/https?:\/\//i, /ignore (all |any )?(previous|prior|above)/i, /忽略(之前|以上|前面)/];

export type FlowPattern = {
  key: string;
  agent: string;
  tools: string[];
  /** 每个工具用到过的参数键（不含值）。 */
  argKeys: Record<string, string[]>;
  support: number;
  /** 出现在哪些轮次（session/turn），留作审核依据。 */
  turns: string[];
};

type RunTrace = { agent: string; tools: string[]; argKeys: Map<string, Set<string>> };

type Envelope = {
  turn?: string;
  run?: string;
  event?: { type?: string; name?: string; kind?: string; args?: unknown };
};

/** run id 形如 t1.main、t1.macro.2：第二段是 agent 名。 */
function agentOf(run: string): string {
  return run.split(".")[1] ?? "main";
}

/**
 * 从若干会话的记录里挖流程。sessions 是每个会话文件读出来的行（会话 id → 行），纯函数，便于测试。
 *
 * ── 为什么按「工具集合」而不是「严格顺序」比 ──
 * 模型在同一步里并行发起的调用，先后顺序是随机的；按严格顺序比，同一个流程会被拆成好几个变体，
 * 每个都凑不够支持度（真实会话里实测就是这样）。所以先按集合聚合，步骤顺序再取各次运行里的平均先后。
 *
 * ── 为什么挖「最大频繁项集」 ──
 * 有的轮次多调了一个工具，核心流程其实一样：统计每个工具组合在多少个轮次里出现过（子集也算），
 * 只保留「没有更大的频繁超集」的组合。否则 3 步版和 5 步版会同时被提出来，人要审两份重复的。
 */
export function minePatterns(
  sessions: ReadonlyMap<string, readonly unknown[]>,
  { minSupport = SKILL_MINING.minSupport as number }: { minSupport?: number } = {},
): FlowPattern[] {
  type Acc = {
    agent: string;
    tools: string[];
    turns: Set<string>;
    ranks: Map<string, number[]>;
    keys: Map<string, Set<string>>;
  };
  const groups = new Map<string, Acc>();
  for (const [session, entries] of sessions) {
    const finished = new Set<string>();
    const skilled = new Set<string>();
    const runs = new Map<string, RunTrace & { turn: string }>();
    for (const raw of entries) {
      const entry = raw as { kind?: string; turn?: string; status?: string; envelope?: Envelope };
      if (entry.kind === "turn" && entry.turn && (entry.status === "completed" || entry.status === "capped"))
        finished.add(entry.turn);
      if (entry.kind !== "event") continue;
      const { turn, run, event } = entry.envelope ?? {};
      if (!turn || !run || event?.type !== "tool.called" || !event.name) continue;
      // 这一轮加载过 skill，就整轮不算：已有 skill 覆盖的流程不再重复生成。
      if (event.name === "use_skill") skilled.add(turn);
      if (event.kind !== "data" && event.kind !== "compute") continue;
      const trace: RunTrace & { turn: string } = runs.get(run) ?? {
        turn,
        agent: agentOf(run),
        tools: [],
        argKeys: new Map(),
      };
      runs.set(run, trace);
      if (!trace.tools.includes(event.name)) trace.tools.push(event.name);
      const keys = trace.argKeys.get(event.name) ?? new Set<string>();
      if (event.args && typeof event.args === "object" && !Array.isArray(event.args))
        for (const key of Object.keys(event.args)) keys.add(key);
      trace.argKeys.set(event.name, keys);
    }
    for (const trace of runs.values()) {
      if (!finished.has(trace.turn) || skilled.has(trace.turn)) continue;
      // 一个运行最多看前 maxTools 个工具：子集个数是 2 的 n 次方，得给它封顶。
      const order = trace.tools.slice(0, SKILL_MINING.maxTools);
      if (order.length < SKILL_MINING.minSteps) continue;
      const where = `${session}/${trace.turn}`;
      for (let mask = 1; mask < 1 << order.length; mask++) {
        const subset = order.filter((_, index) => mask & (1 << index));
        if (subset.length < SKILL_MINING.minSteps || subset.length > SKILL_MINING.maxSteps) continue;
        const tools = [...subset].sort();
        const key = `${trace.agent}|${tools.join(",")}`;
        const acc = groups.get(key) ?? {
          agent: trace.agent,
          tools,
          turns: new Set(),
          ranks: new Map(),
          keys: new Map(),
        };
        groups.set(key, acc);
        // 同一轮里同一个 agent 跑了两次，只算一次支持度。
        if (acc.turns.has(where)) continue;
        acc.turns.add(where);
        for (const tool of subset) {
          acc.ranks.set(tool, [...(acc.ranks.get(tool) ?? []), order.indexOf(tool)]);
          acc.keys.set(tool, new Set([...(acc.keys.get(tool) ?? []), ...(trace.argKeys.get(tool) ?? [])]));
        }
      }
    }
  }
  const frequent = [...groups.entries()].filter(([, acc]) => acc.turns.size >= minSupport);
  const maximal = frequent.filter(
    ([key, acc]) =>
      !frequent.some(
        ([other, bigger]) =>
          other !== key &&
          bigger.agent === acc.agent &&
          bigger.tools.length > acc.tools.length &&
          acc.tools.every((tool) => bigger.tools.includes(tool)),
      ),
  );
  const mean = (values: readonly number[]) =>
    values.reduce((sum, value) => sum + value, 0) / (values.length || 1);
  return maximal
    .map(([key, acc]): FlowPattern => {
      const tools = [...acc.tools].sort(
        (a, b) => mean(acc.ranks.get(a) ?? []) - mean(acc.ranks.get(b) ?? []) || a.localeCompare(b),
      );
      return {
        key,
        agent: acc.agent,
        tools,
        argKeys: Object.fromEntries(tools.map((tool) => [tool, [...(acc.keys.get(tool) ?? [])].sort()])),
        support: acc.turns.size,
        turns: [...acc.turns].sort(),
      };
    })
    .sort((a, b) => b.support - a.support || b.tools.length - a.tools.length || a.key.localeCompare(b.key));
}

/** 候选的名字：flow-<agent>-<第一步>-<最后一步>，撞名就加序号。 */
export function candidateName(pattern: FlowPattern, taken: ReadonlySet<string>): string {
  const slug = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const base =
    `flow-${slug(pattern.agent)}-${slug(pattern.tools[0] ?? "")}-${slug(pattern.tools.at(-1) ?? "")}`
      .slice(0, 60)
      .replace(/-+$/, "");
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`;
  return name;
}

/** 候选 SKILL.md：结构是挖出来的，「什么时候用」「答之前查什么」留 TODO 给人写。 */
export function candidateText(name: string, pattern: FlowPattern, app: string): string {
  const flow = pattern.tools.join(" → ");
  return [
    "---",
    `name: ${name}`,
    `description: "${TODO}: say when to use this flow. Mined from ${pattern.support} completed turns where the ${pattern.agent} agent ran ${flow}."`,
    "metadata:",
    "  origin: agent-created",
    "  status: candidate",
    `  support: "${pattern.support}"`,
    `  agent: "${pattern.agent}"`,
    "---",
    `# ${name}`,
    "",
    `> Candidate mined from ${pattern.support} completed turns in which no skill was loaded. Rewrite every ${TODO} line, then run \`${app} skills approve ${name}\`.`,
    "",
    "## When to use",
    "",
    `${TODO}: the questions this flow answers, and when it does not apply.`,
    "",
    "## Steps",
    "",
    ...pattern.tools.map((tool, index) => {
      const keys = pattern.argKeys[tool] ?? [];
      return `${index + 1}. Call \`${tool}\`${keys.length ? ` (arguments used: ${keys.join(", ")})` : ""}.`;
    }),
    "",
    "## Checks before answering",
    "",
    `${TODO}: what must hold in the results before the answer is written (dates, coverage, what to say when a step returns nothing).`,
    "",
  ].join("\n");
}

type LedgerEntry = { kind: "suggested" | "approved" | "rejected"; name: string; key?: string; at: string };

async function ledger(home: string): Promise<LedgerEntry[]> {
  try {
    return (await readLog(join(home, LEDGER_FILE))) as LedgerEntry[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function record(home: string, entry: LedgerEntry): Promise<void> {
  const log = await LogWriter.open(join(home, LEDGER_FILE));
  try {
    await log.append(entry);
    await log.sync();
  } finally {
    await log.close();
  }
}

async function exists(path: string): Promise<boolean> {
  return fs.access(path).then(
    () => true,
    () => false,
  );
}

/** 读 sessions 目录下所有会话（坏掉的文件跳过，不让一份坏文件挡住整次挖掘）。 */
export async function readSessions(dir: string): Promise<Map<string, unknown[]>> {
  const sessions = new Map<string, unknown[]>();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return sessions;
  }
  for (const name of names.filter((n) => n.endsWith(".jsonl")).sort()) {
    try {
      sessions.set(name.replace(/\.jsonl$/, ""), await readLog(join(dir, name)));
    } catch {
      // 坏文件跳过
    }
  }
  return sessions;
}

export type SuggestResult = {
  written: { name: string; pattern: FlowPattern }[];
  seen: number;
  skipped: number;
};

/**
 * 生成候选：账本里出现过的流程（提过、批过、拒过）不再提，避免每次跑都把同一个流程塞回来。
 */
export async function suggestSkills(options: {
  home: string;
  sessionsDir: string;
  skillsDir: string;
  builtin: readonly string[];
  app: string;
  now: Date;
  minSupport?: number;
}): Promise<SuggestResult> {
  const patterns = minePatterns(
    await readSessions(options.sessionsDir),
    options.minSupport !== undefined ? { minSupport: options.minSupport } : {},
  );
  const known = await ledger(options.home);
  const handled = new Set(known.map((entry) => entry.key).filter(Boolean));
  const taken = new Set<string>([...options.builtin, ...known.map((entry) => entry.name)]);
  for (const dir of [options.skillsDir, join(options.home, CANDIDATES_DIR)])
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) taken.add(name);
  const fresh = patterns.filter((pattern) => !handled.has(pattern.key));
  const written: SuggestResult["written"] = [];
  for (const pattern of fresh.slice(0, SKILL_MINING.maxCandidates)) {
    const name = candidateName(pattern, taken);
    taken.add(name);
    const dir = join(options.home, CANDIDATES_DIR, name);
    const text = candidateText(name, pattern, options.app);
    // 生成时就按内置标准校验一遍：模板本身不合规，人改完也放行不了。
    parseSkill(join(dir, "SKILL.md"), text, { dir: name, strict: true });
    await writePrivate(join(dir, "SKILL.md"), text);
    await writePrivate(join(dir, "evidence.json"), `${JSON.stringify(pattern, null, 2)}\n`);
    await record(options.home, { kind: "suggested", name, key: pattern.key, at: options.now.toISOString() });
    written.push({ name, pattern });
  }
  return { written, seen: patterns.length, skipped: patterns.length - fresh.length };
}

export async function listCandidates(
  home: string,
): Promise<{ name: string; support?: number; flow?: string }[]> {
  const root = join(home, CANDIDATES_DIR);
  const names = (await fs.readdir(root).catch(() => [] as string[])).sort();
  const found: { name: string; support?: number; flow?: string }[] = [];
  for (const name of names) {
    try {
      const pattern = JSON.parse(await fs.readFile(join(root, name, "evidence.json"), "utf8")) as FlowPattern;
      found.push({ name, support: pattern.support, flow: pattern.tools.join(" → ") });
    } catch {
      found.push({ name });
    }
  }
  return found;
}

/** 放行前的全部检查；返回问题清单，空清单才能放行。 */
export function approvalProblems(name: string, text: string, builtin: readonly string[]): string[] {
  const problems: string[] = [];
  if (!NAME.test(name)) problems.push(`name "${name}" is not lowercase letters, digits and hyphens`);
  if (builtin.includes(name))
    problems.push(`"${name}" is a built-in skill's name: a skill of yours would replace it`);
  const todo = text.split("\n").filter((line) => line.includes(TODO)).length;
  if (todo) problems.push(`${todo} line(s) still say ${TODO}: rewrite them first`);
  for (const pattern of SUSPICIOUS)
    if (pattern.test(text))
      problems.push(`the text matches ${pattern}: a skill must not carry links or override instructions`);
  try {
    parseSkill(`${name}/SKILL.md`, text, { dir: name, strict: true });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  return problems;
}

export async function approveSkill(options: {
  home: string;
  skillsDir: string;
  name: string;
  builtin: readonly string[];
  now: Date;
}): Promise<{ ok: true; path: string } | { ok: false; problems: string[] }> {
  const { home, skillsDir, name } = options;
  const dir = join(home, CANDIDATES_DIR, name);
  let text: string;
  try {
    text = await fs.readFile(join(dir, "SKILL.md"), "utf8");
  } catch {
    return { ok: false, problems: [`no candidate named ${name}`] };
  }
  const problems = approvalProblems(name, text, options.builtin);
  if (await exists(join(skillsDir, name))) problems.push(`a skill named ${name} is already in ${skillsDir}`);
  if (problems.length) return { ok: false, problems };
  const target = join(skillsDir, name, "SKILL.md");
  await writePrivate(target, text.replace("status: candidate", "status: approved"));
  let key: string | undefined;
  try {
    key = (JSON.parse(await fs.readFile(join(dir, "evidence.json"), "utf8")) as FlowPattern).key;
  } catch {
    key = undefined;
  }
  await record(home, { kind: "approved", name, ...(key ? { key } : {}), at: options.now.toISOString() });
  await fs.rm(dir, { recursive: true, force: true });
  return { ok: true, path: target };
}

export async function rejectSkill(home: string, name: string, now: Date): Promise<boolean> {
  const dir = join(home, CANDIDATES_DIR, name);
  if (!(await exists(dir))) return false;
  let key: string | undefined;
  try {
    key = (JSON.parse(await fs.readFile(join(dir, "evidence.json"), "utf8")) as FlowPattern).key;
  } catch {
    key = undefined;
  }
  await record(home, { kind: "rejected", name, ...(key ? { key } : {}), at: now.toISOString() });
  await fs.rm(dir, { recursive: true, force: true });
  return true;
}
