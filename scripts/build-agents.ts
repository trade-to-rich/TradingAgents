#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 从 specs/agents/*.md 生成 src/agents/builtin.generated.ts。
 *
 * 每个 spec 是 YAML front matter + 正文提示词。generated 文件是它们编译后的形状，
 * 引擎只读 generated。上游用这个流程保持一致；改了 spec 就要重跑一次。
 *
 * 用法：bun scripts/build-agents.ts
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SPECS = join(ROOT, "specs/agents");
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

const previous = await readFile(OUT, "utf8");
const skillsPart = previous.slice(previous.indexOf("export const BUILTIN_SKILLS"));

const body = `export const BUILTIN_AGENTS: readonly AgentFile[] = ${JSON.stringify(agents, null, 2)};\n\n`;
await writeFile(OUT, header + body + skillsPart, "utf8");
console.log(`已生成 ${specs.length} 个 agent：${specs.map((s) => s.name).join(", ")}`);
