// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 只在 Tauric 账号里、本机没有的会话：和本地的排在一起显示，打开某一个时才复制过来，
 * 之后它就像普通会话一样能恢复、能同步。
 *
 * ── 没有合并，只有取舍 ──
 * 两边都有的会话，以本地为准；两边内容不一致时，同步对它暂停。
 * 为什么不做合并：会话文件是 append-only 的行式日志，两份分叉后强行合并，
 * 会产生一份「谁都没真正跑出来过」的对话，比丢失更难解释。
 *
 * ── 复制过来之前要整份校验 ──
 * 校验三件事：字节数和账号声明的一致、每一行都是完整的、文件头的会话 id 对得上。
 * 任何一项不过就不落地——宁可重新下载一次，也不要把半份会话变成可用会话。
 * （中断的下载只会留下一个隐藏的临时文件，永远不会被当成会话。）
 */

import { constants, promises as fs } from "node:fs";
import { errorText, message } from "../contracts/index.js";
import { SESSIONS, SYNC } from "../contracts/limits.js";
import { SESSION_ID } from "./engine.js";
import {
  downloadOf,
  fileOf,
  listSessions,
  pendingDeletions,
  SessionError,
  type SessionSummary,
  sessionsDir,
  takeLock,
} from "./session.js";
import type { RemoteSessions } from "./sync.js";

type Call = { signal?: AbortSignal };

/**
 * 列出本机的会话；如果同步开着（有 Tauric 密钥），把只在账号里的也一并列出。
 * 最新的在前，最多 limit 条。账号里的那些标记 where: "account"。
 *
 * 账号列不出来时，不能整个失败——本地会话照常列出，只是把问题写在文字里告诉用户。
 * 理由：列表功能的主用途是打开本地会话，远端不可达不该让人连本地都打不开。
 */
export async function allSessions(
  dir: string,
  remote: Pick<RemoteSessions, "list"> | undefined,
  { limit = SESSIONS.listed as number, signal }: { limit?: number } & Call = {},
): Promise<{ sessions: SessionSummary[]; problem?: string }> {
  const here = await listSessions(dir, { limit });
  if (!remote) return { sessions: here };
  let listed: Awaited<ReturnType<RemoteSessions["list"]>>;
  try {
    listed = await remote.list(limit, signal ? { signal } : {});
  } catch (error) {
    return { sessions: here, problem: message("sync.listFailed", { reason: errorText(error) }) };
  }
  // 本地有的就显示本地的；如果它正在被从账号删除，那它已经算不存在了，不再单独列出。
  const known = new Set(await pendingDeletions(dir));
  const local = new Set(
    (await fs.readdir(sessionsDir(dir)).catch(() => [] as string[])).map((name) =>
      name.replace(/\.jsonl$/, ""),
    ),
  );
  const away = listed
    .filter((one) => SESSION_ID.test(one.id) && !known.has(one.id) && !local.has(one.id) && one.size > 0)
    .map(
      (one): SessionSummary => ({
        id: one.id,
        created: one.created,
        updated: one.updated,
        title: one.title,
        turns: 0,
        where: "account",
      }),
    );
  const sessions = [...here, ...away]
    .sort((a, b) => b.updated.getTime() - a.updated.getTime())
    .slice(0, limit);
  return { sessions };
}

/** 会话 `id` 是否在本机。 */
export async function isHere(dir: string, id: string): Promise<boolean> {
  return fs.access(fileOf(dir, id)).then(
    () => true,
    () => false,
  );
}

/**
 * 把会话 `id` 从账号复制到本机；本地已有就不动（本地那份优先）。
 *
 * 过程：按账号声明的字节数分段读 → 校验（字节数正好、每行完整可解析、文件头的 id 对得上）
 * → 全部通过才放到正式位置。校验失败什么都不留。
 * 为什么要分段读：会话文件可能不小，一次性拉下来再校验，失败就白拉了。
 */
export async function download(
  dir: string,
  id: string,
  remote: Pick<RemoteSessions, "describe" | "readSession">,
  call: Call = {},
): Promise<"downloaded" | "here"> {
  if (!SESSION_ID.test(id)) throw new SessionError(message("session.badId", { id }));
  if (await isHere(dir, id)) return "here";
  // 正在被从账号删除的会话已经算不存在了，哪怕 Tauric 那边还留着。
  if ((await pendingDeletions(dir)).includes(id)) throw new SessionError(message("session.missing", { id }));
  const found = await remote.describe(id, call);
  if (!found || found.size === 0) throw new SessionError(message("session.missing", { id }));
  await fs.mkdir(sessionsDir(dir), { recursive: true, mode: 0o700 });
  const lock = await takeLock(dir, id);
  // 用隐藏文件名且不符合会话文件的命名规则：不会被列出来，下次下载同一个 id 时会被直接覆盖。
  const temporary = downloadOf(dir, id);
  try {
    if (await isHere(dir, id)) return "here";
    if ((await pendingDeletions(dir)).includes(id))
      throw new SessionError(message("session.missing", { id }));
    await fs.rm(temporary, { force: true });
    const bytes = await readWhole(id, found.size, remote, call);
    checkCopy(id, bytes);
    const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      // 用硬链接而不是重命名：如果这期间正好有人创建了同名会话文件，链接会失败——
      // 那就保留人家的那份，不覆盖。这是一种天然的「不抢别人的东西」。
      await fs.link(temporary, fileOf(dir, id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "here";
      throw error;
    }
    await syncFolder(sessionsDir(dir));
    return "downloaded";
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => {});
    await lock.release();
  }
}

/** 取账号里会话 `id` 的 size 个字节，按 SYNC.chunkBytes 分段，每段长度都按请求给足。 */
async function readWhole(
  id: string,
  size: number,
  remote: Pick<RemoteSessions, "readSession">,
  call: Call,
): Promise<Buffer> {
  const parts: Buffer[] = [];
  for (let from = 0; from < size; ) {
    const to = Math.min(size, from + SYNC.chunkBytes);
    const part = Buffer.from(await remote.readSession(id, from, to - 1, call));
    if (part.length !== to - from) {
      throw new SessionError(message("sync.copyIncomplete", { id, got: from + part.length, size }));
    }
    parts.push(part);
    from = to;
  }
  return Buffer.concat(parts, size);
}

/** 一份副本必须满足：每一行都完整、每行都能解析、第一行是本会话 id 的文件头。 */
function checkCopy(id: string, bytes: Buffer): void {
  const text = bytes.toString("utf8");
  if (!text.endsWith("\n")) throw new SessionError(message("sync.copyDamaged", { id, line: 0 }));
  const lines = text.slice(0, -1).split("\n");
  for (const [index, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new SessionError(message("sync.copyDamaged", { id, line: index + 1 }));
    }
    if (index === 0) {
      const header = value as { kind?: unknown; id?: unknown } | null;
      if (header?.kind !== "session" || header.id !== id)
        throw new SessionError(message("sync.copyNotThis", { id }));
    }
  }
}

/** 让目录的条目落盘（比如新出现的文件名）；不是所有系统都支持，所以尽力而为。 */
async function syncFolder(path: string): Promise<void> {
  const handle = await fs.open(path, "r").catch(() => undefined);
  await handle?.sync().catch(() => {});
  await handle?.close().catch(() => {});
}
