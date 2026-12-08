// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 磁盘上的会话：一个会话一个 append-only 文件，所以对话既能恢复、也能回看。
 *
 * ── 文件里装什么 ──
 * 1. 事件：按「读者看到的样子」存（成品文本，不含推理），回看时看到的就是当时看到的。
 * 2. 提交（commit）：一轮结束时写一条，说明这场对话如何被改变。
 *
 * ── 为什么恢复只用 commit ──
 * 事件用于「看」，commit 用于「接着跑」。这样区分的好处：
 * 一轮如果没正常结束（进程崩了），它的事件还在、能看到现场，
 * 但那条 commit 没写，所以恢复时不会把半截对话当成历史继续喂给模型。
 * 这是「保留现场但不当真」的取舍。
 */

import { promises as fs } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { SESSIONS_DIR } from "../config/index.js";
import {
  type EventEnvelope,
  errorText,
  type Message,
  message,
  NOTICE,
  type RouteName,
  withoutReplay,
} from "../contracts/index.js";
import { SESSIONS } from "../contracts/limits.js";
import {
  DamagedLogError,
  Lock,
  LogWriter,
  readLog,
  readLogHead,
  readPrivate,
  writePrivate,
} from "../store/index.js";
import {
  type EvidenceRecord,
  type EvidenceRow,
  EvidenceStore,
  type RestoredEvidence,
  restoreEvidence,
} from "../tools/evidence-store.js";
import type { RunRecord } from "./delegation.js";
import {
  type AskOptions,
  type Engine,
  EventQueue,
  newSessionId,
  type RestoredState,
  SESSION_ID,
  type Turn,
} from "./engine.js";
import { type RemoteSessions, SessionSync, type SyncOptions } from "./sync.js";

type Header = { kind: "session"; id: string; created: string };
type TurnEntry = {
  kind: "turn";
  turn: string;
  /** 这一轮跑的模型。 */
  model: string;
  /** 它的路由，供恢复时用（不含密钥与地址）。 */
  route?: RouteName;
  /**
   * 这一轮里服务商附带的数据（replay）只能回传给「同一 provider、同一端点、同一模型」。
   * 没有这一项时，该轮的 replay 一律不回传。
   * 为什么逐轮记：中途换了模型，前面几轮的数据就不能再发给新模型了。
   */
  replayKey?: string;
  status: string;
  replaced?: Message[];
  added: Message[];
  tokens?: number;
  runs: RunRecord[];
};
/** 会话从下一轮起跑在哪个模型上：既是下一轮用的，也是恢复时用的。 */
type ModelEntry = {
  kind: "model";
  route: RouteName;
  /** replay 数据能回传给谁；之前别的模型附带的那些不在此列。 */
  replayKey?: string;
  at: string;
};
type Entry = { kind: "event"; envelope: EventEnvelope } | TurnEntry | ModelEntry | EvidenceRow;

/** 会话列表里显示的一条；turns 统计的是已经提交（真正完成）的轮数。 */
export type SessionSummary = {
  id: string;
  created: string;
  updated: Date;
  title: string;
  turns: number;
  /** 只存在于 Tauric 账号、本机还没有（所以轮数不计）。 */
  where?: "account";
};

/** 同步打开时把会话复制到 Tauric：复制到哪、哪些绝不能发、以及同步是否仍开着。 */
export type SyncSetup = Pick<SyncOptions, "remote" | "metadata" | "stillOn">;

/** 造出这个会话的引擎：要么全新，要么接着文件里停下的地方继续。 */
export type EngineBuilder = (init: {
  session: string;
  restore?: RestoredState;
  /** 会话的结果记录（evidence）；每条一产生就写进文件，不等一轮结束。 */
  evidence?: EvidenceStore;
}) => Engine;

/** 会话从下一个问题起要跑的模型：它建出来的引擎，以及它的路由。 */
type ModelSwitch = {
  build: EngineBuilder;
  route: RouteName;
  /** 新模型的 replay 能回传给谁；旧模型附带的那些不会发给它。 */
  replayKey: string | undefined;
  /** 切换时如果带来了 Tauric 密钥、且同步开着，会话要复制到哪。 */
  sync?: SyncSetup;
};

export class SessionError extends Error {
  override readonly name = "SessionError";
}

export class Session {
  private writes: Promise<void> = Promise.resolve();
  private failed = false;
  /** 有份数据没法保存在本机（只提示一次，避免刷屏）。 */
  private unkept = false;
  private sync: SessionSync | undefined;
  /** 正在跑的那一轮；有它的话，切换模型要等这一轮结束。 */
  private running: object | undefined;
  /** 最近一次被请求的复制（由带密钥的那次切换触发）。 */
  private wantedSync: SyncSetup | undefined;
  /** 一轮跑着的时候切到的模型，等这一轮结束后才生效。 */
  private next: ModelSwitch | undefined;

  private constructor(
    readonly id: string,
    private current: Engine,
    /** 会话的结果记录；接手的引擎继续往这里发布，不断档。 */
    private readonly evidence: EvidenceStore,
    /** 会话文件与它的锁；如果一开始就存不下来，两者都没有。 */
    private readonly log: LogWriter | undefined,
    private readonly lock: Lock | undefined,
    /** 最近几轮的事件，用来重绘界面；interrupted 表示最后一轮没正常结束（崩溃）。 */
    readonly replay: { events: EventEnvelope[]; interrupted: boolean },
    /** 要告诉用户的问题：文件被修补过、某次写入失败了等。 */
    private readonly report: (problem: string) => void,
  ) {}

  /** 新建一个会话；如果存不下来，就无文件继续跑，并只说一次。 */
  static async start(
    dir: string,
    build: EngineBuilder,
    report: (problem: string) => void,
    sync?: SyncSetup,
  ): Promise<Session> {
    const id = newSessionId();
    let lock: Lock | undefined;
    let log: LogWriter | undefined;
    try {
      lock = await takeLock(dir, id);
      const header: Header = { kind: "session", id, created: new Date().toISOString() };
      log = await LogWriter.open(fileOf(dir, id), header);
    } catch (error) {
      await log?.close().catch(() => {});
      await lock?.release().catch(() => {});
      log = undefined;
      lock = undefined;
      report(message("session.unsaved", { reason: errorText(error) }));
    }
    try {
      // 记录（evidence）经由会话的写队列落盘，排在所属轮次的 commit 之前——
  // 保证 commit 被读到的时候，它引用的记录一定已经存在。
      let session: Session | undefined;
      const evidence = new EvidenceStore(
        (rows) => session?.write(rows),
        undefined,
        (record, payload) => session?.keep(keptOf(dir, id), record, payload),
      );
      session = new Session(
        id,
        build({ session: id, evidence }),
        evidence,
        log,
        lock,
        { events: [], interrupted: false },
        report,
      ).syncing(sync);
      return session;
    } catch (error) {
      await log?.close().catch(() => {});
      await lock?.release().catch(() => {});
      throw error;
    }
  }

  /**
   * 接着会话 `id` 跑，引擎用的模型带 `replayKey`。
   * 两种情况拒绝打开：会话正被别处占用（文件锁），或者文件已损坏。
   */
  static async resume(
    dir: string,
    id: string,
    replayKey: string | undefined,
    build: EngineBuilder,
    report: (problem: string) => void,
    sync?: SyncSetup,
  ): Promise<Session> {
    if (!SESSION_ID.test(id)) throw new SessionError(message("session.badId", { id }));
    const path = fileOf(dir, id);
    try {
      await fs.access(path);
    } catch {
      throw new SessionError(message("session.missing", { id }));
    }
    const lock = await takeLock(dir, id);
    let log: LogWriter | undefined;
    try {
      // 先检查再以追加方式打开：追加时若文件头残缺，修补动作会把残段切掉，所以必须先确认文件可用。
      const [header] = (await readLogHead(path)) as [Header | null | undefined];
      if (typeof header !== "object" || header === null || header.kind !== "session")
        throw new SessionError(message("session.damaged", { id, line: 1 }));
      log = await LogWriter.open(path);
      if (log.repairedBytes) report(message("session.repaired", { id }));
      let values: unknown[];
      try {
        values = await readLog(path);
      } catch (error) {
        throw error instanceof DamagedLogError
          ? new SessionError(message("session.damaged", { id, line: error.line }))
          : error;
      }
      const rest = values.slice(1) as Entry[];
      const { restore, replay, evidence: kept, inForce } = restored(rest, replayKey);
      await readKept(keptOf(dir, id), kept.records);
      let session: Session | undefined;
      const evidence = new EvidenceStore(
        (rows) => session?.write(rows),
        kept,
        (record, payload) => session?.keep(keptOf(dir, id), record, payload),
      );
      session = new Session(
        id,
        build({ session: id, restore, evidence }),
        evidence,
        log,
        lock,
        replay,
        report,
      ).syncing(sync);
      // 恢复用的模型和上次接着跑的模型不一样：记为一次切换。
      // 否则以后切回去时，会把「这次没发给它的东西」又带回来。
      // 在把会话交出去之前就写进文件，这样读文件的人看到的已经是它恢复时用的那个模型。
      const route = session.current.route;
      if (route && replayKey !== inForce) {
        const entry: ModelEntry = {
          kind: "model",
          route,
          ...(replayKey !== undefined ? { replayKey } : {}),
          at: new Date().toISOString(),
        };
        session.write([entry]);
        await session.writes;
      }
      session.catchUp();
      return session;
    } catch (error) {
      await log?.close().catch(() => {});
      await lock.release().catch(() => {});
      throw error;
    }
  }

  /** 下一轮要用的引擎。 */
  get engine(): Engine {
    return this.current;
  }

  /**
   * 从下一个问题起换模型，并且以后也恢复在这个模型上。
   *
   * 时机：两轮之间就立刻切；正有一轮在跑时，等它按原模型跑完再切——
   * 不能中途换，否则前半段的推理和后半段的请求对不上。
   * 对话内容照旧延续，但旧模型为自己附加的 replay 不发给新模型；
   * 历史大小要重新数，因为换了 tokenizer，旧计数不再有效。
   */
  switchTo(next: ModelSwitch): void {
    this.next = next;
    this.takeUp();
  }

  /**
   * 切到的那个模型的引擎，从当前引擎停下的位置接手，前提是没有一轮正在跑。
   * 切换立刻落到文件里并随会话一起复制，这样以后恢复就恢复在新模型上。
   */
  private takeUp(asking = false): void {
    const next = this.next;
    // 新问题会等引擎一空下来就用上新模型，哪怕上一轮还在收尾落盘。
    if (!next || (this.running && !asking)) return;
    // 先读状态再判断：引擎还忙时，切换会一直等着不生效。
    const { history, historyTokens, ...counters } = this.current.state();
    this.next = undefined;
    const same = next.replayKey !== undefined && next.replayKey === this.current.replayKey;
    const restore = same
      ? { history, ...(historyTokens !== undefined ? { historyTokens } : {}), ...counters }
      : { history: history.map((message) => withoutReplay(message)), ...counters };
    this.current = next.build({ session: this.id, restore, evidence: this.evidence });
    // 先改「复制到哪」再启动同步：顺序反了会把改动发到它已经不该去的地方。
    if (next.sync) this.syncWith(next.sync);
    const entry: ModelEntry = {
      kind: "model",
      route: next.route,
      ...(next.replayKey !== undefined ? { replayKey: next.replayKey } : {}),
      at: new Date().toISOString(),
    };
    this.write([entry], (size) => this.sync?.schedule(size));
  }

  /**
   * 通过 `setup` 把会话从头复制一遍。触发有两种：会话运行时打开了同步；或者带来了一个密钥
   * （可能属于另一个账号）。所以上一次复制在最后一页上传完之后就不能再往下走。
   * 多次请求时以最后一次为准。
   */
  syncWith(setup: SyncSetup): void {
    this.wantedSync = setup;
    this.writes = this.writes.then(async () => {
      if (this.wantedSync !== setup) return;
      const running = this.sync;
      this.sync = undefined;
      await running?.close().catch(() => {});
      this.syncing(setup);
      // 这期间写下的所有内容都随新的复制一起走。
      this.catchUp();
    });
  }

  /** 一轮结束了：跑着时切到的模型现在接手。 */
  private ended(turn: object): void {
    if (this.running !== turn) return;
    this.running = undefined;
    try {
      this.takeUp();
    } catch (error) {
      this.report(message("session.switchFailed", { reason: errorText(error) }));
    }
  }

  /**
   * 通过引擎提问。会话自己读这一轮的事件，所以不管调用方读不读，内容都会被记录；
   * 最后一个事件写完后，这一轮才提交。
   * 读到一半就走，等同于取消这一轮（和直接用引擎时一样）。
   */
  ask(question: string, options?: AskOptions): Turn {
    this.takeUp(true);
    const engine = this.current;
    const turn = engine.ask(question, options);
    const running = {};
    this.running = running;
    const coalesce = new TextCoalescer();
    const events = new EventQueue(() => turn.cancel());
    const record = (envelopes: EventEnvelope[]) =>
      this.write(envelopes.map((envelope) => ({ kind: "event", envelope })));
    const pumped = (async () => {
      try {
        for await (const envelope of turn.events) {
          record(coalesce.add(envelope));
          events.push(envelope);
        }
      } finally {
        record(coalesce.flush());
        events.close();
      }
    })();
    // 跑着时切到的模型，在这一轮结束后接手——不管它是怎么结束的。
    // 时机在「给出结局之前」：这样切换的结果会随这一轮一起保存，
    // 之后读到结局的人再问「现在用什么模型」，看到的就是新模型。
    const outcome = Promise.all([turn.outcome, pumped]).then(
      async ([result]) => {
        const commit: TurnEntry = {
          kind: "turn",
          turn: turn.id,
          model: engine.model,
          ...(engine.route ? { route: engine.route } : {}),
          ...(engine.replayKey !== undefined ? { replayKey: engine.replayKey } : {}),
          status: result.status,
          ...result.history,
          runs: result.runs.map((run) => ({ ...run, messages: withoutReasoning(run.messages) })),
        };
        this.write([commit], (size) => this.sync?.schedule(size));
        this.ended(running);
        await this.writes;
        return result;
      },
      async (error: unknown) => {
        this.ended(running);
        await this.writes;
        throw error;
      },
    );
    return { id: turn.id, events, outcome, cancel: turn.cancel };
  }

  async close(): Promise<void> {
    // 等所有写入落定，包括排着队的那些——一次开始得晚的复制要能追上正在排队的那批。
    for (let waited: Promise<void> | undefined; waited !== this.writes; ) {
      waited = this.writes;
      await waited;
    }
    await this.sync?.close();
    await this.log?.close().catch(() => {});
    await this.lock?.release();
  }

  /**
   * 把一条记录的负载（大块数据）存在本机 `folder` 里，写入排在记录行之前。
   * 顺序这样定的理由：崩溃时最多留下一个「没人引用的负载」，不会出现「记录引用了不存在的负载」。
   * 不保存的会话不存负载；负载写不进去只说一次，会话继续用预览文本往下存。
   */
  private keep(folder: string, record: string, payload: unknown): void {
    if (!this.log) return;
    this.writes = this.writes.then(async () => {
      if (this.failed) return;
      try {
        await writePrivate(join(folder, `${record}.json`), JSON.stringify(payload));
      } catch (error) {
        if (!this.unkept) this.report(message("session.payloadNotKept", { reason: errorText(error) }));
        this.unkept = true;
      }
    });
  }

  /** 开始向 Tauric 复制（仅对已保存到文件的会话）。 */
  private syncing(setup: SyncSetup | undefined): this {
    if (setup && this.log) {
      this.sync = new SessionSync({ ...setup, path: this.log.path, id: this.id, report: this.report });
    }
    return this;
  }

  /**
   * 补发上一次运行时没发出去的内容。
   * 崩溃可能留下「上一轮 commit 之后那些还没落盘的行」，所以发送前先把文件刷成持久状态，
   * 否则发出去的内容可能比本地还全。失败按写入失败的方式上报。
   */
  private catchUp(): void {
    const log = this.log;
    if (!log || !this.sync) return;
    this.writes = this.writes.then(async () => {
      if (this.failed) return;
      try {
        await log.sync();
        this.sync?.schedule(await log.size());
      } catch (error) {
        this.failed = true;
        this.report(message("session.noLongerSaved", { reason: errorText(error) }));
      }
    });
  }

  /**
   * 把一次写入排队。第一次失败上报一次，然后停止记录（反复报同一处失败没有意义）。
   * 带 `committed` 时，写完后刷成持久并报出当时文件大小——同步只认到这个大小为止，
   * 不会把还没提交完的内容发出去。
   */
  private write(entries: unknown[], committed?: (size: number) => void): void {
    const log = this.log;
    if (!log || !entries.length) return;
    this.writes = this.writes.then(async () => {
      if (this.failed) return;
      try {
        await log.append(...entries);
        if (committed) {
          await log.sync();
          committed(await log.size());
        }
      } catch (error) {
        this.failed = true;
        this.report(message("session.noLongerSaved", { reason: errorText(error) }));
      }
    });
  }
}

/** 列出 `dir` 下的会话，最新的在前。 */
export async function listSessions(
  dir: string,
  { limit = SESSIONS.listed as number }: { limit?: number } = {},
): Promise<SessionSummary[]> {
  const folder = sessionsDir(dir);
  let names: string[];
  try {
    names = (await fs.readdir(folder)).filter(
      (name) => name.endsWith(".jsonl") && SESSION_ID.test(name.slice(0, -".jsonl".length)),
    );
  } catch {
    return [];
  }
  const stats = await Promise.allSettled(
    names.map(async (name) => ({ name, mtime: (await fs.stat(join(folder, name))).mtime })),
  );
  const files = stats.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const summaries: SessionSummary[] = [];
  for (const file of files.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())) {
    if (summaries.length >= limit) break;
    const [header, ...entries] = (await readLogHead(join(folder, file.name))) as [Header, ...Entry[]];
    if (header?.kind !== "session") continue;
    // 不是条目的一行（null、纯数字）直接跳过，不当成错误——
    // 文件被截断时最后一行往往是残的，跳过它是恢复能继续的前提。
    const asked = entries.find(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        e.kind === "event" &&
        e.envelope?.event?.type === "turn.started",
    );
    const title =
      asked?.kind === "event" && asked.envelope.event.type === "turn.started"
        ? asked.envelope.event.question
        : "";
    // 每个已提交的轮次是一行，开头和它的 turn 条目相同。
    const text = await fs.readFile(join(folder, file.name), "utf8").catch(() => "");
    const turns = text.match(/^\{"kind":"turn"/gm)?.length ?? 0;
    summaries.push({ id: header.id, created: header.created, updated: file.mtime, title, turns });
  }
  return summaries;
}

/**
 * 会话 `id` 跑在哪个路由上：取最后一次运行或最后一次切换记录下来的；
 * 文件读不出来则返回 undefined。
 */
export async function savedRoute(dir: string, id: string): Promise<RouteName | undefined> {
  if (!SESSION_ID.test(id)) return undefined;
  try {
    const values = await readLog(fileOf(dir, id));
    const routed = (values.slice(1) as Entry[]).filter(
      (entry): entry is TurnEntry | ModelEntry =>
        (entry?.kind === "turn" || entry?.kind === "model") && entry.route !== undefined,
    );
    return routed.at(-1)?.route;
  } catch {
    return undefined;
  }
}

/** home 目录 `dir` 下的会话存在哪。 */
export function sessionsDir(dir: string): string {
  return join(dir, SESSIONS_DIR);
}

/** 账号侧的删除先记在这里，等 Tauric 确认：一个会话 id 的清单。 */
function pendingFile(dir: string): string {
  return join(sessionsDir(dir), "deleting.json");
}

export async function pendingDeletions(dir: string): Promise<string[]> {
  try {
    const parsed: unknown = JSON.parse((await readPrivate(pendingFile(dir))) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

async function setPending(dir: string, change: (ids: string[]) => string[]): Promise<void> {
  const ids = [...new Set(change(await pendingDeletions(dir)))];
  if (ids.length || (await readPrivate(pendingFile(dir)).catch(() => undefined)) !== undefined) {
    await writePrivate(pendingFile(dir), `${JSON.stringify(ids)}\n`);
  }
}

/**
 * 一次删除生效到哪一步：两边都删了、只删了本地（账号里本来就无副本）、
 * 本地删了账号那边还挂着、或者（只在账号里的会话）已删、或那边挂着等确认。
 */
export type Deleted = "everywhere" | "here" | "pending" | "account" | "accountPending";

/**
 * 删除会话 `id`：删本地，如果同步开着再通过 `remote` 删账号里的。
 * 正在任何地方被打开的会话不删——删除途中被别处写入，文件会坏。
 * 先记下「账号侧要删」再删文件：顺序反过来的话，删完文件又连不上 Tauric，就永远删不干净。
 * 结论分三种：两边都删了、只删本地、账号侧挂着等重试。
 */
export async function deleteSession(
  dir: string,
  id: string,
  remote?: Pick<RemoteSessions, "deleteSession" | "describe">,
): Promise<Deleted> {
  if (!SESSION_ID.test(id)) throw new SessionError(message("session.badId", { id }));
  const path = fileOf(dir, id);
  try {
    await fs.access(path);
  } catch {
    // 只在账号里存在的会话，要确认账号真有时才在那边删。
    // 为什么必须先确认：Tauric 对任何 id 的删除请求都返回成功，
    // 不打这个提前量的话，一个拼错的 id 也会显示「已删除」，实际什么都没删。
    if (!remote) throw new SessionError(message("session.missing", { id }));
    let found: { size: number } | undefined;
    try {
      found = await remote.describe(id);
    } catch (error) {
      throw new SessionError(message("sync.deleteUnconfirmed", { id, reason: errorText(error) }));
    }
    if (!found) throw new SessionError(message("session.missing", { id }));
    // 和「下载时占用」用同一把锁：删除过程中不会再有别的进程把它复制到本机。
    const lock = await takeLock(dir, id);
    try {
      await setPending(dir, (ids) => [...ids, id]);
    } finally {
      await lock.release();
    }
    return (await sendDeletion(dir, id, remote)) === "everywhere" ? "account" : "accountPending";
  }
  const lock = await takeLock(dir, id);
  try {
    if (remote) await setPending(dir, (ids) => [...ids, id]);
    // 先删负载，最后删会话文件。顺序理由：删除若被打断，会话仍在列表里，可以再删一次；
    // 反过来先删文件，负载就成了永远清不掉的垃圾。
    await fs.rm(keptOf(dir, id), { recursive: true, force: true });
    // 崩溃时可能在会话文件旁边留下一个「从账号拉下来的副本」，里面是同一份数据，一并清掉。
    await fs.rm(downloadOf(dir, id), { force: true });
    await fs.rm(path);
  } finally {
    await lock.release();
  }
  if (!remote) return "here";
  return sendDeletion(dir, id, remote);
}

/** 从账号里删除 `id`；现在连不上 Tauric 就先挂着等下次。 */
async function sendDeletion(
  dir: string,
  id: string,
  remote: Pick<RemoteSessions, "deleteSession">,
): Promise<"everywhere" | "pending"> {
  try {
    await remote.deleteSession(id);
    await setPending(dir, (ids) => ids.filter((pending) => pending !== id));
    return "everywhere";
  } catch {
    return "pending";
  }
}

/** 把之前没发出去的账号删除请求补发；又失败的继续等下次。 */
export async function sendPendingDeletions(
  dir: string,
  remote: Pick<RemoteSessions, "deleteSession">,
): Promise<void> {
  for (const id of await pendingDeletions(dir)) {
    try {
      await remote.deleteSession(id);
      await setPending(dir, (ids) => ids.filter((pending) => pending !== id));
    } catch {
      // 这次没删成，留着下次再试。
    }
  }
}

/** 从账号拉回来的副本先写在这里，确认无误后才成为会话 `id`：隐藏文件，不出现在列表里。 */
export function downloadOf(dir: string, id: string): string {
  return join(sessionsDir(dir), `.${id}.download.tmp`);
}

export function fileOf(dir: string, id: string): string {
  return join(sessionsDir(dir), `${id}.jsonl`);
}

/**
 * 恢复出来的记录里，那些负载留在本机的，在这里读回去。
 * 某个负载读不出来时，那条记录只剩预览文本——和它在另一台电脑上的样子一致。
 */
async function readKept(folder: string, records: EvidenceRecord[]): Promise<void> {
  for (const record of records) {
    if (!record.local_only) continue;
    const text = await readPrivate(join(folder, `${record.id}.json`)).catch(() => undefined);
    if (text === undefined) continue;
    try {
      record.payload = JSON.parse(text);
    } catch {
      // 文件被截断时当作「没有负载」处理：宁可少一份数据，也不能让解析异常炸掉恢复。
    }
  }
}

/** 会话 `id` 把留在本机的负载存在这里，一条记录一个文件；从不参与同步。 */
function keptOf(dir: string, id: string): string {
  return join(sessionsDir(dir), `${id}.local`);
}

export async function takeLock(dir: string, id: string): Promise<Lock> {
  const path = join(sessionsDir(dir), `${id}.lock`);
  const lock = await Lock.acquire(path);
  if (lock instanceof Lock) return lock;
  if (lock.stuck) {
    throw new SessionError(message("session.lockStuck", { id, path: lock.stuck }));
  }
  if (!lock.heldBy) throw new SessionError(message("session.lockUnreadable", { id, path }));
  if (lock.heldBy.host !== hostname()) {
    throw new SessionError(message("session.openOnHost", { id, path, ...lock.heldBy }));
  }
  throw new SessionError(message("session.openElsewhere", { id, pid: lock.heldBy.pid }));
}

/**
 * 把各条 commit 累加出来的对话与计数器，以及最近几轮的事件。
 * 服务商为自己附加的数据，只保留「在同一个 replay key 下写出的那一份」——
 * 换了模型的旧数据带不回来。
 */
function restored(
  entries: Entry[],
  replayKey: string | undefined,
): {
  restore: RestoredState;
  replay: Session["replay"];
  evidence: RestoredEvidence;
  /** 这段对话上次接着跑时用的 replay key：来自最后一轮，或来自一次切换。 */
  inForce: string | undefined;
} {
  let history: Message[] = [];
  const evidenceRows: EvidenceRow[] = [];
  const committed = new Set<string>();
  let historyTokens: number | undefined;
  let seq = 0;
  let turns = 0;
  let nudged = false;
  /** 同上：这段对话最后使用过的 replay key。 */
  let inForce: string | undefined;
  const events: EventEnvelope[] = [];
  const turnNumber = (id: string | undefined) => Number(id?.slice(1) ?? 0) || 0;
  for (const entry of entries) {
    if (entry.kind === "evidence" || entry.kind === "evidence.part") {
      evidenceRows.push(entry);
      continue;
    }
    if (entry.kind === "model") {
      // 切到过另一个模型：这段对话是在「不带旧模型附加数据」的状态下继续的，
      // 所以历史要按这条规则重新洗一遍，把旧的 replay 去掉。
      if (entry.replayKey === undefined || entry.replayKey !== inForce) {
        history = history.map((message) => withoutReplay(message));
        historyTokens = undefined;
      }
      inForce = entry.replayKey;
      continue;
    }
    if (entry.kind === "turn") {
      committed.add(entry.turn);
      inForce = entry.replayKey;
      const forModel = (messages: Message[]) =>
        replayKey !== undefined && entry.replayKey === replayKey
          ? messages
          : messages.map((message) => withoutReplay(message));
      if (entry.replaced) history = forModel(entry.replaced);
      history = [...history, ...forModel(entry.added)];
      // 用模型上次量出的大小；但如果历史在它量完之后又被改过（被压缩替换、或新增了内容），
      // 那个数字就不作数了，置空让它重新量。
      if (entry.tokens !== undefined) historyTokens = entry.tokens;
      else if (entry.replaced || entry.added.length) historyTokens = undefined;
      // 这条记录是为另一个模型写的：它当初的计量口径不是现在这套，所以也要置空。
      if (replayKey === undefined || entry.replayKey !== replayKey) historyTokens = undefined;
      turns = Math.max(turns, turnNumber(entry.turn));
      continue;
    }
    const { envelope } = entry;
    events.push(envelope);
    // 从所有记录下来的事件里折出来算，不只是「重绘出来的」和「已提交的」那些轮次——
    // 否则崩溃前那半轮的提示会被漏掉，恢复后可能重复弹。
    if (envelope.event.type === "notice" && envelope.event.code === NOTICE.capabilityUnavailable)
      nudged = true;
    seq = Math.max(seq, envelope.seq + 1);
    turns = Math.max(turns, turnNumber(envelope.turn));
  }
  const ids = [...new Set(events.map((e) => e.turn).filter((t): t is string => t !== undefined))];
  const shown = new Set(ids.slice(-SESSIONS.replayTurns));
  const replay = events.filter((e) => e.turn === undefined || shown.has(e.turn));
  const lastTurn = ids.at(-1);
  const interrupted =
    lastTurn !== undefined &&
    !events.some(
      (e) =>
        e.turn === lastTurn &&
        (e.event.type === "turn.completed" ||
          e.event.type === "turn.cancelled" ||
          e.event.type === "turn.failed"),
    );
  return {
    restore: {
      history,
      seq,
      turns,
      ...(historyTokens !== undefined ? { historyTokens } : {}),
      ...(nudged ? { nudged } : {}),
    },
    replay: { events: replay, interrupted },
    evidence: restoreEvidence(evidenceRows, committed),
    inForce,
  };
}

function withoutReasoning(messages: Message[]): Message[] {
  return messages.flatMap((message): Message[] => {
    if (message.role !== "assistant") return [message];
    const parts = message.parts.filter((part) => part.type !== "reasoning");
    return parts.length ? [{ role: "assistant", parts }] : [];
  });
}

/**
 * 主 agent 的流式文本按「一段一条事件」保存，写入时机是「下一次任何事件到来之前」。
 *
 * 为什么这样存：流式输出是逐字符来的，如果每个字符一条事件，文件会爆掉；
 * 攒成一段再写，既保留时间顺序，又不至于产生海量记录。
 *
 * 什么不存：主 agent 的思考内容不存，只记「它想过、想了多久」（每段一个空的 reasoning 事件），
 * 这样恢复出来的轮次还能显示思考耗时；子 agent 的推理与正文也不存，
 * 它们的报告和消息已经在自己的记录里了。
 */
export class TextCoalescer {
  private pending: EventEnvelope | undefined;

  add(envelope: EventEnvelope): EventEnvelope[] {
    const { event } = envelope;
    if (event.type === "model.reasoning.delta") {
      if (envelope.parent !== undefined || this.pending?.event.type === "model.reasoning.delta") return [];
      // 先把之前攒着的正文刷出去，再开始标记思考。
      // 顺序理由：正文和思考在时间线上不能交错，否则界面会显示出「写了又倒回去想」的假象。
      const before = this.flush();
      this.pending = { ...envelope, event: { type: "model.reasoning.delta", text: "" } };
      return before;
    }
    if (event.type === "model.text.delta") {
      if (envelope.parent !== undefined) return [];
      // 思考到这里结束：先把它对应的空事件刷出去，再开始攒正文。
      const before = this.pending?.event.type === "model.reasoning.delta" ? this.flush() : [];
      const text = this.pending?.event.type === "model.text.delta" ? this.pending.event.text : "";
      this.pending = {
        ...(this.pending ?? envelope),
        event: { type: "model.text.delta", text: text + event.text },
      };
      return before;
    }
    // 其他任何事件都可能往时间线上加内容，所以先把手里的正文刷出去，保证顺序不乱。
    return [...this.flush(), envelope];
  }

  flush(): EventEnvelope[] {
    const pending = this.pending;
    this.pending = undefined;
    return pending ? [pending] : [];
  }
}
