// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 一个技能附带的磁盘文件：`references/` 和 `assets/` 下的文本文件，
 * 按「相对技能目录的路径」列出，并负责安全地读出其中一个。
 *
 * 为什么要有「安全地读」这一层：技能是用户可以放的，路径里可能带 `../`、
 * 也可能是个指向外部的符号链接。不做校验就能读，等于把整个文件系统暴露给模型。
 */
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { SKILL_FILE_BYTES } from "../contracts/limits.js";
import { RESOURCE_DIRS } from "./skill-file.js";

/** The longest path a skill's file is named by, as use_skill takes it. */
export const SKILL_PATH_CHARS = 200;

/** The text files under the skill's resource directories, within the size bound, sorted. */
export function listSkillFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    let entries: string[];
    try {
      entries = readdirSync(join(dir, at));
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(at, entry);
      // 不跟随符号链接：技能的文件只应属于它自己。跟出去就能读到别人的目录。
      const stat = lstatSync(join(dir, path));
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && stat.size <= SKILL_FILE_BYTES) {
        const listed = path.split(sep).join("/");
        // 只有「use_skill 真的能交出来」的文件才列入清单：路径长度可接受、且内容是文本。
        // 列了却取不回来，模型会一直试，白花步数。
        if (listed.length <= SKILL_PATH_CHARS && readBounded(join(dir, path)) !== undefined)
          found.push(listed);
      }
    }
  };
  for (const root of RESOURCE_DIRS) walk(root);
  return found.sort();
}

/**
 * 读出一个已列出的技能文件。四道闸门，任一不过就返回 undefined（当作不存在）：
 * 1. 必须是刚才列出的那一个（不在清单里的一律拒）。
 * 2. 解析符号链接之后，仍要落在技能目录内。
 * 3. 内容是文本，不是二进制。
 * 4. 大小在限制之内。
 *
 * 第 2 条最容易被忽略：先查路径字符串有没有 `../` 是不够的，
 * 目录里放一个指向 `/etc` 的链接就绕过去了。必须在解析链接（realpath）之后再比一次。
 */
export function readSkillFile(dir: string, listed: readonly string[], file: string): string | undefined {
  const wanted = normalize(file).split(sep).join("/");
  if (isAbsolute(file) || wanted.startsWith("../") || !listed.includes(wanted)) return undefined;
  try {
    const root = realpathSync(dir);
    const path = realpathSync(join(dir, wanted));
    const inside = relative(root, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) return undefined;
    return readBounded(path);
  } catch {
    return undefined;
  }
}

/** A regular file's text, read no further than the size bound; undefined when over it, or not text. */
function readBounded(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(SKILL_FILE_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > SKILL_FILE_BYTES) return undefined;
    }
    const bytes = buffer.subarray(0, length);
    return bytes.includes(0) ? undefined : bytes.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Every listed file's text, for a skill compiled into the executable. */
export function readSkillFiles(dir: string, listed: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    listed.flatMap((file) => {
      const text = readSkillFile(dir, listed, file);
      return text === undefined ? [] : [[file, text]];
    }),
  );
}
