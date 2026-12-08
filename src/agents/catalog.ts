// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 一个会话能提供哪些专家与技能。
 *
 * ── 专家的来源 ──
 * 先内置，再用户放在 home 目录下的（`agents/<name>.md`）。
 *
 * ── 技能的三层优先级 ──
 * 1. home 目录里的（`skills/<name>/SKILL.md`）——最高。
 * 2. 各 agent 客户端之间共享的（`~/.agents/skills`）——中间。
 * 3. 内置的——最低。
 * 同名时高优先级覆盖低的，并给出提示说明覆盖了谁。
 *
 * ── 为什么用户的自定义优先 ──
 * 用户明确写了，就是要覆盖内置版本。但覆盖必须说出来，否则「改了没生效」和「改了生效了但被覆盖」
 * 两种情况看起来一样。
 *
 * ── 加载失败怎么办 ──
 * 用不了的文件跳过，并提示是哪个文件、为什么。
 * 内置的不用运行时检查——它们在编译时就校验过了，坏的话根本编不出来。
 */
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errorText, message } from "../contracts/index.js";
import { type AgentFile, parseAgentFile } from "./agent-file.js";
import { BUILTIN_AGENTS, BUILTIN_SKILLS } from "./builtin.generated.js";
import { listSkillFiles } from "./skill-dir.js";
import { parseSkill, type SkillFile } from "./skill-file.js";

/** Where a built-in agent or skill comes from, as `/agents` and `/skills` show it. */
export const BUILT_IN = "built-in";

/** An agent or skill with where it comes from: built-in, or the user file's path. */
export type CatalogEntry<T> = T & { source: string };

export type Catalog = {
  agents: CatalogEntry<AgentFile>[];
  skills: CatalogEntry<SkillFile>[];
  /** What was skipped or will not be used, one line each. */
  notices: string[];
};

export function builtinCatalog(): Catalog {
  return {
    agents: BUILTIN_AGENTS.map((agent) => ({ ...agent, source: BUILT_IN })),
    skills: BUILTIN_SKILLS.map((skill) => ({ ...skill, source: BUILT_IN })),
    notices: [],
  };
}

/**
 * 把内置的与用户提供的东西合起来：
 * - 专家：`agents` 目录下的文件，覆盖同名的内置专家。
 * - 技能：`skills` 目录下的，覆盖 `shared`（`~/.agents/skills`）里的。
 *
 * `tools` 是「这个 agent 可以点名的所有工具」的清单。三类情况会被跳过：
 * 用户专家点名了不存在的工具、通配符一个都没匹配到、点名了不存在的技能。
 * 跳过而不是「部分生效」的原因：一个缺了工具的 agent 跑起来会表现得很奇怪，
 * 让人以为是模型不行，其实是配置写错了。
 */
export async function loadCatalog(
  dirs: { agents: string; skills: string; shared?: string },
  tools: readonly string[],
): Promise<Catalog> {
  const notices: string[] = [];
  const skip = (path: string, problem: string) =>
    notices.push(message("agentFiles.skipped", { path, problem }));
  const skillsIn = (root: string) =>
    userFiles(root, "dirs", skip, (path, text) => {
      const dir = dirname(path);
      const { skill, warnings } = parseSkill(path, text, {
        dir: basename(dir),
        files: listSkillFiles(dir),
        strict: false,
      });
      for (const warning of warnings) notices.push(message("agentFiles.warning", { path, problem: warning }));
      return skill;
    });
  const skills = layered(
    [
      builtinCatalog().skills,
      ...(dirs.shared ? [await skillsIn(dirs.shared)] : []),
      await skillsIn(dirs.skills),
    ],
    skip,
    notices,
  );
  const known = new Set(skills.map((skill) => skill.name));
  const agents = (
    await userFiles(dirs.agents, "files", skip, (path, text) => parseAgentFile(path, text))
  ).filter((agent) => {
    const problem =
      matchTools(agent.tools, tools).missing.map((tool) => `no tool matches ${tool}`)[0] ??
      agent.skills.filter((skill) => !known.has(skill)).map((skill) => `there is no skill ${skill}`)[0];
    if (problem) skip(agent.source, problem);
    else if (agent.model !== undefined)
      notices.push(message("agentFiles.modelReserved", { path: agent.source }));
    return !problem;
  });
  // 用户的专家会覆盖同名的内置专家，界面列表也这样显示；技能那边同样覆盖，并额外给出提示
  // （技能规范要求这么做）。
  return { agents: layered([builtinCatalog().agents, agents], skip), skills, notices };
}

/**
 * 从 `names` 里挑出被 `patterns` 命中的，按 `names` 的顺序返回，同时返回那些一个都没匹配到的模式。
 *
 * 模式就是工具名，或者带 `*` 的通配（`*` 代表任意多个字符）。
 * 为什么要返回「没匹配到的」：写错一个模式名不该静默失效，而该让作者看到。
 */
export function matchTools(
  patterns: readonly string[],
  names: readonly string[],
): { tools: string[]; missing: string[] } {
  const tests = patterns.map((pattern) => ({
    pattern,
    test: new RegExp(`^${pattern.split("*").map(escapePattern).join(".*")}$`),
  }));
  return {
    tools: names.filter((name) => tests.some(({ test }) => test.test(name))),
    missing: tests.filter(({ test }) => !names.some((name) => test.test(name))).map(({ pattern }) => pattern),
  };
}

/** An agent's prompt with the recipes of the skills it lists. */
export function withSkills(agent: AgentFile, skills: readonly SkillFile[]): string {
  const recipes = agent.skills.flatMap((name) => {
    const skill = skills.find((item) => item.name === name);
    return skill ? [`Skill ${skill.name}:\n${skill.body}`] : [];
  });
  return [agent.prompt, ...recipes].join("\n\n");
}

/**
 * 把几层东西叠起来，`layers` 从低优先级到高优先级，每个名字只留一个：
 * - 高层的一个会替换掉低层同名的那个，并在 `notices` 里说一句。
 * - 同一层里出现两个同名的，后一个跳过（同层争抢没有正当理由，多半是复制粘贴出的错）。
 */
function layered<T extends { name: string; source: string }>(
  layers: readonly (readonly T[])[],
  skip: (path: string, problem: string) => void,
  notices?: string[],
): T[] {
  const byName = new Map<string, T>();
  for (const layer of layers) {
    const taken = new Map<string, string>();
    for (const item of layer) {
      const first = taken.get(item.name);
      if (first !== undefined) {
        skip(item.source, `${first} is named ${item.name} too`);
        continue;
      }
      taken.set(item.name, item.source);
      const shadowed = byName.get(item.name);
      if (shadowed && notices)
        notices.push(
          message("agentFiles.shadows", { path: item.source, name: item.name, other: shadowed.source }),
        );
      byName.set(item.name, item);
    }
  }
  return [...byName.values()];
}

/** The user's files of one kind under `root`, parsed, in path order; a missing directory has none. */
async function userFiles<T>(
  root: string,
  layout: "files" | "dirs",
  skip: (path: string, problem: string) => void,
  parse: (path: string, text: string) => T,
): Promise<CatalogEntry<T>[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") skip(root, errorText(error));
    return [];
  }
  // 技能的目录可能是一个符号链接——共享技能的客户端常常是这么安装的，所以链接也要当成目录。
  const isDir = async (entry: Dirent) =>
    entry.isDirectory() ||
    (entry.isSymbolicLink() &&
      (await stat(join(root, entry.name)).catch(() => undefined))?.isDirectory() === true);
  const kept = await Promise.all(
    entries.map(async (entry) =>
      (layout === "files" ? entry.isFile() && entry.name.endsWith(".md") : await isDir(entry))
        ? entry
        : undefined,
    ),
  );
  const paths = kept
    .filter((entry): entry is Dirent => entry !== undefined)
    .map((entry) => (layout === "files" ? join(root, entry.name) : join(root, entry.name, "SKILL.md")))
    .sort();
  const found: CatalogEntry<T>[] = [];
  for (const path of paths) {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (error) {
      // 没有 SKILL.md 的目录不是技能（可能是别的客户端的数据目录），静默跳过；
      // 但如果 SKILL.md 存在却读不出来，那要报出来——文件权限或编码问题不该被当成「没有这个技能」。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") skip(path, errorText(error));
      continue;
    }
    try {
      found.push({ ...parse(path, text), source: path });
    } catch (error) {
      // 解析器的报错开头已经带了文件路径（和行号），这里去掉重复部分，只留行列信息接在后面。
      const problem = errorText(error);
      const at = problem.startsWith(path) ? /^:(\d+)?:? ?/.exec(problem.slice(path.length)) : null;
      skip(
        path,
        at ? `${at[1] ? `line ${at[1]}: ` : ""}${problem.slice(path.length + at[0].length)}` : problem,
      );
    }
  }
  return found;
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
