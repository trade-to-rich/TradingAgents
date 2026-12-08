// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 会话里工具返回的所有结果，按编号（e1、e2……）记录，模型用这些编号引用它们。
 *
 * ── 一个会话一个库，所有 run 共用 ──
 * 主 agent 和每个子 agent 都往这里写，所以编号在整个会话里唯一（不是每个 run 各自从 e1 开始）。
 * 这样主 agent 引用子 agent 查到的数据时，编号不会撞车。
 * 每条记录都标出它出自哪个 run、哪一步，方便事后追。
 *
 * ── 三种东西不进来 ──
 * 被取消的调用、已经收尾的轮次、校验没过工具契约的结果——都不记录。
 * 理由：前两者属于没完成的动作，记下来会让引用指向不存在的东西；后者是脏数据，不该进入证据链。
 *
 * ── 写入时机很关键 ──
 * 记录一产生就写进会话文件，排在所属轮次的 commit 之前。
 * 所以恢复时只认「已提交轮次」的记录：崩溃那半轮的记录虽然写进去了，但没 commit，不会被恢复。
 * 这与 session.ts 里「事件用于看、commit 用于接着跑」是同一套设计。
 *
 * ── 负载（大块数据）怎么处理 ──
 * 只有在「数据允许随同步外传」且「没超过大小上限」时，负载才跟着会话同步；
 * 否则负载留在本机（keep），会话文件里只写记录本身和它的预览。
 */
import { citedIds, type JsonValue, type Source } from "../contracts/index.js";
import { EVIDENCE } from "../contracts/limits.js";
import type { ReferenceSource } from "./references.js";
import type { Provenance } from "./tool.js";

export type EvidenceRecord = {
  id: string;
  turn: string;
  run: string;
  /** The run's step that made the call. */
  step: number;
  call: string;
  tool: string;
  args: JsonValue;
  /** The call's arguments in a few words, as people see them. */
  label: string;
  /** The data; absent when it was kept on the computer that fetched it and this is another. */
  payload?: unknown;
  /** The start of the rendered result, kept with the record wherever it goes. */
  preview: string;
  /** The records the call's arguments referenced. */
  inputs: string[];
  provenance: Provenance;
  /** The payload's size as JSON. */
  bytes: number;
  /** The payload is kept on this computer, not written to the session; the record and preview are. */
  local_only?: true;
};

export type EvidenceDraft = Pick<
  EvidenceRecord,
  "call" | "tool" | "args" | "label" | "preview" | "inputs" | "provenance"
> & {
  payload: unknown;
};

/** One call's view of the store: what it may reference, and where its own result is recorded. */
export type EvidenceScope = ReferenceSource & {
  readonly run: string;
  readonly step: number;
  get(id: string): EvidenceRecord | undefined;
  /** Record a result; undefined when the call was cancelled or its turn has closed. */
  publish(draft: EvidenceDraft): EvidenceRecord | undefined;
};

export type RestoredEvidence = { records: EvidenceRecord[]; next: number };

type MetaRow = Omit<EvidenceRecord, "payload"> & { kind: "evidence"; payload?: unknown; parts?: number };
type PartRow = { kind: "evidence.part"; id: string; i: number; data: string };
export type EvidenceRow = MetaRow | PartRow;

export class EvidenceStore {
  private readonly records = new Map<string, EvidenceRecord>();
  private next: number;
  /** Payload bytes written to the session so far. */
  private written = 0;
  private readonly closed = new Set<string>();

  /**
   * 三个外部依赖，各管一段：
   * - sink：记录行写到哪（会话文件）。
   * - keep：只留在本机的负载存到哪；注意它写在记录行之前，保证记录出现时负载已就绪。
   * - restored：恢复时读回来的内容。
   */
  constructor(
    private readonly sink?: (rows: EvidenceRow[]) => void,
    restored?: RestoredEvidence,
    private readonly keep?: (id: string, payload: unknown) => void,
  ) {
    this.next = restored?.next ?? 1;
    for (const record of restored?.records ?? []) {
      this.records.set(record.id, record);
      if (!record.local_only) this.written += record.bytes;
    }
  }

  get(id: string): EvidenceRecord | undefined {
    return this.records.get(id);
  }

  /** The records a turn published, in order. */
  of(turn: string): EvidenceRecord[] {
    return [...this.records.values()].filter((record) => record.turn === turn);
  }

  /** Publish nothing more for `turn`: its outcome is being written. */
  closeTurn(turn: string): void {
    this.closed.add(turn);
  }

  /** Whether a result's data may be copied with a synced session: its own, and every record it was computed from. */
  private syncs(draft: EvidenceDraft): boolean {
    return (
      draft.provenance.syncs === true &&
      draft.inputs.every((id) => {
        const input = this.records.get(id);
        return input !== undefined && !input.local_only;
      })
    );
  }

  /** The view of one step's calls in run `run` of `turn`; a call publishes only while `signal` is live. */
  scope(turn: string, run: string, step: number, signal: AbortSignal): EvidenceScope {
    const first = this.next;
    return {
      run,
      step,
      // 从这一刻起分配的编号，都算「本步进行中」——可能来自本步的调用，也可能来自同时跑的其他 run。
      // 用途是让「引用同一步的结果」这个检查能准确判断，而不是一律拒绝或一律放行。
      pending: (id) => !this.records.has(id) && Number(id.slice(1)) >= first,
      get: (id) => this.records.get(id),
      payload: (id) => {
        const record = this.records.get(id);
        if (!record) return undefined;
        const at = { run: record.run, step: record.step };
        return record.payload === undefined
          ? { localOnly: true as const, ...at }
          : { payload: record.payload, ...at };
      },
      publish: (draft) => {
        if (signal.aborted || this.closed.has(turn)) return undefined;
        const bytes = Buffer.byteLength(JSON.stringify(draft.payload) ?? "null");
        const kept =
          !this.syncs(draft) || bytes > EVIDENCE.recordBytes || this.written + bytes > EVIDENCE.sessionBytes;
        const record: EvidenceRecord = {
          id: `e${this.next++}`,
          turn,
          run,
          step,
          ...draft,
          bytes,
          ...(kept ? { local_only: true as const } : {}),
        };
        this.records.set(record.id, record);
        if (kept) this.keep?.(record.id, record.payload);
        else this.written += bytes;
        this.sink?.(evidenceRows(record));
        return record;
      },
    };
  }
}

/** The records an answer cites, numbered by first appearance, and the ids it cites that name none. */
export function citationsOf(
  answer: string,
  get: (id: string) => EvidenceRecord | undefined,
): { sources: Source[]; missing: string[] } {
  const sources: Source[] = [];
  const missing: string[] = [];
  for (const id of citedIds(answer, (id) => get(id) !== undefined)) {
    const record = get(id);
    if (!record) {
      missing.push(id);
      continue;
    }
    const { source, subject, as_of } = record.provenance;
    sources.push({
      n: sources.length + 1,
      id,
      tool: record.tool,
      label: record.label,
      ...(subject ? { subject } : {}),
      source,
      ...(as_of ? { asOf: as_of } : {}),
    });
  }
  return { sources, missing };
}

/** A record as session rows: one, with its payload, when it fits a line; else its payload split across lines. */
function evidenceRows(record: EvidenceRecord): EvidenceRow[] {
  const { payload, ...meta } = record;
  if (record.local_only) return [{ kind: "evidence", ...meta }];
  const whole: MetaRow = { kind: "evidence", ...meta, payload };
  if (lineBytes(whole) <= EVIDENCE.lineBytes) return [whole];
  const text = JSON.stringify(payload);
  const parts: PartRow[] = [];
  for (let at = 0; at < text.length; ) {
    let size = Math.min(text.length - at, EVIDENCE.lineBytes);
    let part: PartRow;
    for (;;) {
      part = { kind: "evidence.part", id: record.id, i: parts.length, data: text.slice(at, at + size) };
      const bytes = lineBytes(part);
      if (bytes <= EVIDENCE.lineBytes) break;
      // 转义会让这一行的字节数超过它的字符数，所以按超出的比例把目标压下来再试，不要一次减一个字符。
      size = Math.max(1, Math.floor(size * (EVIDENCE.lineBytes / bytes) * 0.98));
    }
    parts.push(part);
    at += size;
  }
  return [{ kind: "evidence", ...meta, parts: parts.length }, ...parts];
}

/**
 * 从会话文件的行里恢复出「已提交轮次」的记录，并算出下一个可用编号。
 *
 * 编号的算法是「越过所有写过的编号」，包括那些属于未提交轮次的。
 * 为什么不能让编号被重复使用：崩溃那半轮的记录虽然没有恢复，但可能已经被别处引用过
 * （比如模型在崩溃前写下了 [e5]）。重新分配 e5 给别的数据，那条引用就指向了错的东西。
 */
export function restoreEvidence(
  rows: readonly EvidenceRow[],
  committed: ReadonlySet<string>,
): RestoredEvidence {
  let next = 1;
  const metas: MetaRow[] = [];
  const parts = new Map<string, string[]>();
  for (const row of rows) {
    if (row.kind === "evidence") {
      next = Math.max(next, Number(row.id.slice(1)) + 1);
      if (committed.has(row.turn)) metas.push(row);
    } else {
      const list = parts.get(row.id) ?? [];
      list[row.i] = row.data;
      parts.set(row.id, list);
    }
  }
  const records: EvidenceRecord[] = [];
  for (const { kind: _, parts: count, payload, ...record } of metas) {
    if (count === undefined) {
      records.push(record.local_only ? record : { ...record, payload });
      continue;
    }
    const list = parts.get(record.id) ?? [];
    // 行数对不上（有片段没写进文件）的记录直接丢弃，不要拼一半。
    // 拼出来的 JSON 要么解析失败，要么解析出一个缺字段的对象——后者更危险，因为它看起来是对的。
    if (list.length !== count || list.some((data) => data === undefined)) continue;
    records.push({ ...record, payload: JSON.parse(list.join("")) });
  }
  return { records, next };
}

function lineBytes(row: EvidenceRow): number {
  return Buffer.byteLength(JSON.stringify(row)) + 1;
}
