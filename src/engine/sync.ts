// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把会话复制到 Tauric（只在你打开了同步时才做，默认关闭）。
 *
 * ── 发的是什么 ──
 * 就是会话文件的字节本身，原样、只发完整的行、按文件里的偏移量发。
 * 每轮 commit 落盘之后，把「到这个 commit 为止、还没确认发出」的那段追加过去。
 * 为什么不发解析后的 JSON：原样传字节，远端拿到的就是本地文件的副本，
 * 恢复时不需要任何转换，也不会有两边解析不一致的问题。
 *
 * ── 每次运行先核对 ──
 * 会话每次跑起来，先只读地核对一遍远端副本和本地文件是否一致。
 * 不一致就不动远端，并让这个会话的同步暂停——两边都在写的情况下，谁覆盖谁都是错的。
 *
 * ── 绝不影响对话本身 ──
 * 这里任何失败都不能让一轮问答失败。出了问题只上报，下一次 commit 再试。
 * 同步是附加功能，不能成为主流程的故障点。
 */

import { promises as fs } from "node:fs";
import { abortableSleep } from "../agents/recovery.js";
import { errorText, message, printable } from "../contracts/index.js";
import { SYNC } from "../contracts/limits.js";
import { DataError } from "../data/errors.js";

type Call = { signal?: AbortSignal };

/** 账号持有的一个会话，按它列表里的形式。 */
export type RemoteSummary = { id: string; created: string; updated: Date; size: number; title: string };

/** 同步用到的会话存储操作（由 Tauric 提供）。 */
export type RemoteSessions = {
  readonly application: string;
  /** 账号里本应用的会话，最新在前，最多 limit 条；只读，不改变任何东西。 */
  list(limit: number, call?: Call): Promise<RemoteSummary[]>;
  /** 这个账号是否托管了本应用的会话；只读。用来区分「远端为空」和「远端根本不支持」。 */
  accepts(call?: Call): Promise<boolean>;
  /** 会话的大小与元信息；Tauric 没有这个 id 时返回 undefined。只读。 */
  describe(id: string, call?: Call): Promise<{ size: number; metadata?: Record<string, string> } | undefined>;
  /** 创建会话，或整份替换它的元信息。 */
  putSession(id: string, metadata: Record<string, string>, call?: Call): Promise<unknown>;
  /** 删除会话；Tauric 没有这个 id 也算成功（删除要幂等，否则重试永远失败）。 */
  deleteSession(id: string, call?: Call): Promise<void>;
  /** 取从 start 到 end（含端点）的字节。 */
  readSession(id: string, start: number, end: number, call?: Call): Promise<Uint8Array>;
  append(
    id: string,
    offset: number,
    lines: string,
    call?: Call,
  ): Promise<{ size: number; verifiedTo: number }>;
};

export type SyncOptions = {
  remote: RemoteSessions;
  /** 会话文件与它的 id（远端会话用的是同一个 id，所以不靠名字靠 id 对应）。 */
  path: string;
  id: string;
  metadata: Record<string, string>;
  /** 同步是否还开着。每次要发请求前都问一次：关掉之后这个会话的同步立刻停。 */
  stillOn?: () => Promise<boolean>;
  report: (problem: string) => void;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  drainMs?: number;
  stopWaitMs?: number;
};

export class SessionSync {
  private worker: Promise<void> | undefined;
  /** 已知落盘的字节数，以及上传最多尝试到过哪里。两者分开是为了重试时知道从哪接着发。 */
  private limit = 0;
  private tried = 0;
  /** 已知与本地一致的远端字节数；这次运行还没核对过远端副本时是 undefined。 */
  private acknowledged: number | undefined;
  private stopped = false;
  private readonly abort = new AbortController();
  constructor(private readonly options: SyncOptions) {}

  /** 把文件上传到第 committed 个字节（这个位置已在磁盘上）；每次 commit 后和恢复时调用。 */
  schedule(committed: number): void {
    if (this.stopped) return;
    this.limit = Math.max(this.limit, committed);
    if (this.worker || this.tried >= this.limit) return;
    this.worker = this.work();
  }

  /** 等一会儿正在进行的上传，然后把剩下的取消并停下。 */
  async close(): Promise<void> {
    await this.within(this.options.drainMs ?? SYNC.drainMs);
    this.stopped = true;
    this.abort.abort();
    // 被取消的请求通常立刻结束；但如果对端不理会取消信号，就只能等有限的时间，
    // 之后强制停掉工作协程——不能让一个不听话的请求把退出流程卡住。
    await this.within(this.options.stopWaitMs ?? SYNC.stopWaitMs);
  }

  /** 等工作协程结束，最多等 ms 毫秒。 */
  private async within(ms: number): Promise<void> {
    if (!this.worker) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.worker, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  /** 每个会话一个工作协程：反复发直到所有已提交的字节都尝试过。 */
  private async work(): Promise<void> {
    try {
      while (!this.stopped && this.tried < this.limit) {
        const target = this.limit;
        await this.drain(target);
        this.tried = target;
      }
    } finally {
      this.worker = undefined;
    }
  }

  private stop(problem: string): void {
    this.stopped = true;
    this.options.report(problem);
  }

  private async drain(target: number): Promise<void> {
    const sleep = this.options.sleep ?? abortableSleep;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.upload(target);
        return;
      } catch (error) {
        if (this.stopped || this.abort.signal.aborted) return;
        const transient =
          !(error instanceof DataError) || error.kind === "unavailable" || error.kind === "rate_limited";
        if (error instanceof DataError && (error.kind === "rejected" || error.kind === "quota")) {
          this.stop(
            message(error.kind === "quota" ? "sync.stoppedQuota" : "sync.stoppedKey", {
              reason: error.message,
            }),
          );
          return;
        }
        if (error instanceof DataError && error.kind === "full") {
          this.stop(message("sync.storageFull", { remainingBytes: error.details.remainingBytes }));
          return;
        }
        if (error instanceof DataError && (error.kind === "conflict" || error.kind === "diverged")) {
          this.stop(message("sync.paused", { reason: error.message }));
          return;
        }
        if (!transient) {
          this.stop(message("sync.refused", { reason: error.message }));
          return;
        }
        // Tauric 如果给了「什么时候再来」的建议，就用它覆盖固定的退避间隔——
        // 服务商知道自己什么时候方便，比本地的固定节奏更靠谱。
        const advised = error instanceof DataError ? (error.details.retryAfterMs ?? 0) : 0;
        const scheduled = SYNC.retryMs[attempt];
        const wait = scheduled === undefined ? undefined : Math.max(scheduled, advised);
        if (wait === undefined) {
          this.options.report(message("sync.unreachable", { reason: errorText(error) }));
          return;
        }
        try {
          await sleep(wait, this.abort.signal);
        } catch {
          return;
        }
      }
    }
  }

  /** 一趟：每次运行只核对一次远端副本，然后把远端缺的、已提交的完整行追加过去。 */
  private async upload(target: number): Promise<void> {
    const { remote, path, id } = this.options;
    const call = { signal: this.abort.signal };
    const file = await fs.readFile(path);
    if (!(await this.stillOn())) return;
    // 账号根本没托管本应用的会话：那既没有可找的、也没有可建的，说一次就停。
    if (this.acknowledged === undefined) {
      if (!(await remote.accepts(call))) {
        this.stop(message("sync.notOffered", { app: remote.application }));
        return;
      }
      // 读取账号信息的这段时间里，同步可能已经被关掉了，要重新确认。
      if (!(await this.stillOn())) return;
      const start = await this.remoteStart(file, call);
      if (start === undefined) return;
      this.acknowledged = start;
    }
    // 只发已提交的完整行：截到 commit 范围内的最后一个换行符为止。
    // 半行发出去，远端解析会在那一行上出错。
    const end = file.subarray(0, Math.min(target, file.length)).lastIndexOf(0x0a) + 1;
    while (this.acknowledged < end) {
      const from = this.acknowledged;
      let chunkEnd = Math.min(end, from + SYNC.chunkBytes);
      if (chunkEnd < end) chunkEnd = file.lastIndexOf(0x0a, chunkEnd - 1) + 1;
      if (chunkEnd <= from) {
        this.stop(message("sync.lineTooLarge"));
        return;
      }
      const chunk = file.subarray(from, chunkEnd).toString("utf8");
      if (!(await this.stillOn())) return;
      let reached = chunkEnd;
      try {
        const { verifiedTo } = await remote.append(id, from, chunk, call);
        if (verifiedTo < chunkEnd) throw new Error(`Tauric confirmed ${verifiedTo} of ${chunkEnd} bytes`);
      } catch (error) {
        // 远端比已确认的位置更靠前：可能是之前一次追加成功但回执丢了，
        // 也可能是别人也在写。所以要核对多出来的那一段是否与本地相同——
        // 不同就说明两边已经分叉，不能再盲目追加。
        const size = error instanceof DataError && error.kind === "conflict" ? error.details.size : undefined;
        if (size === undefined || size <= from || size > end) throw error;
        await this.verify(file, from, size, call);
        reached = size;
      }
      this.acknowledged = reached;
    }
  }

  /** 同步是否还开着；关了就停下，不再发任何内容。 */
  private async stillOn(): Promise<boolean> {
    if (this.stopped) return false;
    if (!this.options.stillOn || (await this.options.stillOn())) return true;
    this.stop(message("sync.turnedOff"));
    return false;
  }

  /**
   * 这次运行从哪个字节开始上传。
   *
   * 三种情况：
   * - 远端没有 → 在 0 处创建。
   * - 远端已有 → 只读核对，绝不修改；并确认它开头那段与本地文件一致。
   * - 同步已被关掉 → 返回 undefined，什么都别做。
   *
   * 为什么远端已有时要核对开头：如果远端开头和本地不一样，说明两边不是同一个会话（
   * id 撞上了，或者被别的东西改过），继续往下追加只会产生一份混杂的文件。
   */
  private async remoteStart(file: Buffer, call: Call): Promise<number | undefined> {
    const { remote, id, metadata } = this.options;
    const found = await remote.describe(id, call);
    if (!found) {
      // 同步一旦关掉就不再创建——哪怕前面已经确认远端没有这个会话。
      if (!(await this.stillOn())) return undefined;
      const title = titleOf(file);
      await remote.putSession(id, title ? { ...metadata, title } : metadata, call);
      return 0;
    }
    if (found.size > file.length) {
      throw new DataError("diverged", "it holds more than this file", { source: "Tauric", size: found.size });
    }
    await this.verify(file, 0, found.size, call);
    // 远端的描述信息跟着会话走（换了模型、或在别的模型上恢复过，它当前用的模型会变）：
    // 这次说的覆盖不一致的字段，其余字段（比如标题）原样保留——
    // 不做整份替换，是为了避免把用户自己改过的标题冲掉。
    const described = found.metadata ?? {};
    if (Object.entries(metadata).some(([key, value]) => described[key] !== value)) {
      if (!(await this.stillOn())) return undefined;
      await remote.putSession(id, { ...described, ...metadata }, call);
    }
    return found.size;
  }

  /** Tauric's bytes from `from` up to `to` must equal the file's. */
  private async verify(file: Buffer, from: number, to: number, call: Call): Promise<void> {
    if (to <= from) return;
    const remote = await this.options.remote.readSession(this.options.id, from, to - 1, call);
    if (!Buffer.from(remote).equals(file.subarray(from, to))) {
      throw new DataError("diverged", "its bytes do not match this file", { source: "Tauric", size: to });
    }
  }
}

/** The most of a session's first question kept as its title in the account's list. */
const TITLE_CHARS = 200;

/** The session's first question, on one printable line, for the account's list; "" when it has none. */
function titleOf(file: Buffer): string {
  for (const line of file.toString("utf8").split("\n")) {
    if (!line.includes('"turn.started"')) continue;
    try {
      const entry = JSON.parse(line) as {
        kind?: string;
        envelope?: { event?: { type?: string; question?: unknown } };
      };
      const event = entry.envelope?.event;
      if (entry.kind !== "event" || event?.type !== "turn.started" || typeof event.question !== "string")
        continue;
      const words = [...printable(event.question).replace(/\s+/g, " ").trim()];
      return words.length > TITLE_CHARS ? `${words.slice(0, TITLE_CHARS - 1).join("")}…` : words.join("");
    } catch {}
  }
  return "";
}
