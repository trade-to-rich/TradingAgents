#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 从 specs/agents 下的 agent 文件与 specs/skills 下的 SKILL.md 生成 src/agents/builtin.generated.ts。
 *
 * 每个 spec 是 YAML front matter + 正文提示词。generated 文件是它们编译后的形状，
 * 引擎只读 generated。上游用这个流程保持一致；改了 spec 就要重跑一次。
 *
 * ── 为什么这个脚本也要生成 skills ──
 * 之前它只生成 agents，skills 那一整段是从旧文件里原样切过来保留的：
 *     const skillsPart = previous.slice(previous.indexOf("export const BUILTIN_SKILLS"));
 * 结果是「在 specs/skills/ 加了目录，跑生成命令也不生效」——这段逻辑本身没问题，
 * 但它让「加 skill」变成了必须手改 generated 文件的活，而那个文件写着 do not edit。
 *
 * 现在两个都从 specs/ 扫出来，语义一致：specs 是源，generated 是产物。
 *
 * 用法：bun scripts/build-agents.ts
 */
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseSkill, RESOURCE_DIRS } from "../src/agents/skill-file.js";

const ROOT = resolve(import.meta.dir, "..");
const SPECS = join(ROOT, "specs/agents");
const SKILL_SPECS = join(ROOT, "specs/skills");
const OUT = join(ROOT, "src/agents/builtin.generated.ts");

type Spec = {
  name: string;
  label: string;
  description: string;
  tier: string;
  tools: string[];
  steps: number;
  prompt: string;
};

/** 解析 front matter：`key: value`，列表写成 `[a, b]`。 */
function parseSpec(text: string, file: string): Spec {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${file}: 缺少 front matter`);

  const fields: Record<string, string> = {};
  for (const line of (match[1] as string).split("\n")) {
    const at = line.indexOf(":");
    if (at < 0) continue;
    fields[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }

  const tools = (fields.tools ?? "")
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  for (const required of ["name", "label", "description", "tier", "steps"]) {
    if (!fields[required]) throw new Error(`${file}: 缺少 ${required}`);
  }

  return {
    name: fields.name as string,
    label: fields.label as string,
    description: fields.description as string,
    tier: fields.tier as string,
    tools,
    steps: Number(fields.steps),
    prompt: (match[2] as string).trim(),
  };
}

const files = (await readdir(SPECS)).filter((name) => name.endsWith(".md")).sort();
const specs: Spec[] = [];
for (const file of files) {
  const text = await readFile(join(SPECS, file), "utf8");
  specs.push(parseSpec(text, file));
}

// 字段顺序与原文件一致：name, label, description, tier, tools, skills, steps, prompt
const agents = specs.map((spec) => ({
  name: spec.name,
  label: spec.label,
  description: spec.description,
  tier: spec.tier,
  tools: spec.tools,
  skills: [] as string[],
  steps: spec.steps,
  prompt: spec.prompt,
}));

// skills 不在这个文件里（它们由 specs/skills 单独生成），保留头部的类型导入
const header = `// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// Generated from specs/; do not edit.
import type { SkillFile } from "./skill-file.js";
import type { AgentFile } from "./agent-file.js";

`;

// ── skills：扫 specs/skills 下每个目录里的 SKILL.md ──
// 每个目录一个技能；附带的 references/、assets/ 下的文本文件一起编进去，
// 这样产物是单文件，不必假设用户的磁盘目录结构（见 skill-file.ts 的 skillFile）。
const skillDirs = (await readdir(SKILL_SPECS, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

const skills = [];
for (const dir of skillDirs) {
  const path = join(SKILL_SPECS, dir, "SKILL.md");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    // 目录里没有 SKILL.md：不是技能，跳过（可能是别的东西）。
    continue;
  }
  // 内置技能严格校验：任何偏离标准都直接抛错，不静默放过。
  const { skill, warnings } = parseSkill(path, text, { dir, strict: true });
  for (const warning of warnings) console.warn(`  ! ${dir}: ${warning}`);

  // 收集附带的文本文件，路径用 / 分隔（与 use_skill 交付的路径一致）。
  const resources: Record<string, string> = {};
  for (const folder of RESOURCE_DIRS) {
    const at = join(SKILL_SPECS, dir, folder);
    const entries = await readdir(at).catch(() => [] as string[]);
    for (const name of entries.sort()) {
      const file = join(at, name);
      if (!(await stat(file)).isFile()) continue;
      resources[`${folder}/${name}`] = await readFile(file, "utf8");
    }
  }

  skills.push({
    name: skill.name,
    description: skill.description,
    body: skill.body,
    ...(skill.metadata ? { metadata: skill.metadata } : {}),
    files: Object.keys(resources).sort(),
    resources,
  });
}

const agentsPart = `export const BUILTIN_AGENTS: readonly AgentFile[] = ${JSON.stringify(agents, null, 2)};\n\n`;
const skillsPart = `export const BUILTIN_SKILLS: readonly SkillFile[] = ${JSON.stringify(skills, null, 2)};\n`;
await writeFile(OUT, header + agentsPart + skillsPart, "utf8");
console.log(`已生成 ${specs.length} 个 agent：${specs.map((s) => s.name).join(", ")}`);
console.log(`已生成 ${skills.length} 个 skill：${skills.map((s) => s.name).join(", ")}`);
