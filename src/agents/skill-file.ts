// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 技能的写法遵循 Agent Skills 标准（agentskills.io/specification）：
 * 一个目录 `<name>/SKILL.md`，YAML frontmatter 里放 `name`、`description`，
 * 以及可选的 `license`、`compatibility`、`metadata`、`allowed-tools`，之后是 Markdown 正文。
 * `references/` 和 `assets/` 下的文件属于这个技能，按需读取；`scripts/` 不执行（这里没有 shell）。
 *
 * ── 内置严、用户宽 ──
 * 内置技能严格按标准校验：它们是自己写的，没有理由不守规矩。
 * 用户技能宽松处理——它可能是为别的客户端写的，标准自己也建议客户端这么做。
 * 具体差别：不合规只算警告，仍然加载；只有「frontmatter 根本读不出来」或「缺 description」
 * 才拒绝加载。
 *
 * 为什么宽严有别：内置的错由我们负责，宽松只会把 bug 藏起来；
 * 用户的文件是别人的资产，不该因为一点格式差异就整个不能用。
 */
import { parse } from "yaml";

export type SkillFile = {
  name: string;
  description: string;
  body: string;
  /** The standard's `metadata` (the built-in skills' `group` places them in the README's figure). */
  metadata?: Record<string, string>;
  /** Its bundled text files by path under the skill's directory (`references/…`, `assets/…`). */
  files: string[];
  /** The bundled files' text, for a skill compiled in; a user's are read from its directory. */
  resources?: Record<string, string>;
};

/** The directories whose files go with a skill and can be read with it. */
export const RESOURCE_DIRS = ["references", "assets"] as const;

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELDS = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools"]);

class SkillFileError extends Error {
  override readonly name = "SkillFileError";
}

/**
 * 从 SKILL.md 的文本、目录名、以及附带的文件解析出一个技能。
 *
 * strict 为真时（内置技能）：任何偏离标准都算错误。
 * 否则（用户技能）：偏离只记警告；只有 frontmatter 读不出来、或缺 description，才算错误。
 */
export function parseSkill(
  file: string,
  text: string,
  options: { dir: string; files?: string[]; resources?: Record<string, string>; strict: boolean },
): { skill: SkillFile; warnings: string[] } {
  const { frontmatter, body } = split(file, text);
  const fields = readYaml(file, frontmatter);
  const warnings: string[] = [];
  const warn = (problem: string) => {
    if (options.strict) throw new SkillFileError(`${file}: ${problem}`);
    warnings.push(problem);
  };
  const field = (key: string): string | undefined => {
    const value = fields[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value === "string") return value.trim();
    warn(`${key} is not text`);
    return typeof value === "number" || typeof value === "boolean" ? String(value) : undefined;
  };
  const description = field("description");
  if (!description) throw new SkillFileError(`${file}: has no description`);
  if (description.length > 1024) warn("description is longer than 1024 characters");
  const given = field("name");
  const name = given || options.dir;
  if (!given) warn("has no name; the directory's is used");
  if (name.length > 64 || !NAME.test(name)) {
    warn(`name "${name}" is not lowercase letters, digits and single hyphens of at most 64 characters`);
  }
  if (name !== options.dir) warn(`name "${name}" differs from its directory "${options.dir}"`);
  const compatibility = field("compatibility");
  if (compatibility && compatibility.length > 500) warn("compatibility is longer than 500 characters");
  for (const key of Object.keys(fields)) if (!FIELDS.has(key)) warn(`${key} is not a field of the standard`);
  const metadata = metadataOf(fields.metadata, warn);
  if (!body) warn("has no text after its frontmatter");
  return {
    skill: {
      name,
      description,
      body,
      ...(metadata ? { metadata } : {}),
      files: [...(options.files ?? [])].sort(),
      ...(options.resources ? { resources: options.resources } : {}),
    },
    warnings,
  };
}

function split(file: string, text: string): { frontmatter: string; body: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // 只有「顶格的 ---」才结束 frontmatter。缩进的 --- 是 YAML 块内容的一部分（比如多行字符串里），
  // 把它当结束符会把正文截掉一段。
  if (lines[0]?.trimEnd() !== "---") throw new SkillFileError(`${file}: must start with a --- line`);
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (end < 0) throw new SkillFileError(`${file}: the frontmatter has no closing --- line`);
  return {
    frontmatter: lines.slice(1, end).join("\n"),
    body: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
  };
}

/**
 * 把 frontmatter 解析成键值对。
 *
 * 一个常见的兜底：手写的文件常把没加引号的值里塞了冒号
 * （`description: Use it: when ...`），这在严格 YAML 里是非法的。
 * 遇到这种失败，把那些值加上引号再读一遍。
 *
 * 为什么值得为它写个兜底：这是手写 YAML 最常见的错误，
 * 而因为这个就把整个技能拒之门外太苛刻——它明明能用，只是描述里多打了个冒号。
 */
function readYaml(file: string, frontmatter: string): Record<string, unknown> {
  const attempt = (source: string): Record<string, unknown> | undefined => {
    try {
      const value: unknown = parse(source);
      if (value === null || value === undefined) return {};
      return typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const read = attempt(frontmatter) ?? attempt(quoteColons(frontmatter));
  if (!read) throw new SkillFileError(`${file}: its frontmatter is not readable YAML`);
  return read;
}

function quoteColons(frontmatter: string): string {
  return frontmatter
    .split("\n")
    .map((line) => {
      const match = /^([A-Za-z][\w-]*):\s+(.*:\s.*)$/.exec(line);
      if (!match || /^["'>|[{]/.test(match[2] as string)) return line;
      return `${match[1]}: ${JSON.stringify(match[2])}`;
    })
    .join("\n");
}

function metadataOf(value: unknown, warn: (problem: string) => void): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    warn("metadata is not a mapping of keys to text");
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>).filter(([key, item]) => {
    if (typeof item === "string") return true;
    warn(`metadata.${key} is not text`);
    return typeof item === "number" || typeof item === "boolean";
  });
  return entries.length ? Object.fromEntries(entries.map(([key, item]) => [key, String(item)])) : undefined;
}
