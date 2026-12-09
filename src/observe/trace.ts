// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把扁平的 append-only 事件流聚合成一次任务的可查询树。
 *
 * ── 为什么放在 observe/ 而不是 engine/ ──
 * 这是纯读侧：只读已经落盘的事件，不改运行时行为、不进模型上下文、不影响会话恢复。
 * 引擎只负责发事件，怎么把这些事件拼起来看，是消费方的事（见 events.ts 的协议注释）。
 *
 * ── 兼容性 ──
 * 所有信封先过 parseEnvelope()：认识的事件严格校验，不认识的跳过。
 * L2 的 step / durationMs 是可选字段，老日志没有时退回推断，并在 incomplete 里如实标注。
 */
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { SESSIONS_DIR } from "../config/index.js";
import { type EventEnvelope, parseEnvelope, type Usage } from "../contracts/index.js";
import { readLog } from "../store/index.js";

/** 一次工具调用：called 与 completed/failed 按 call 配对后的结果。 */
export type TraceCall = {
  call: string;
  name: string;
  label?: string;
  kind?: string;
  status: "ok" | "failed" | "open";
  seq: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  chars?: number;
  evidence?: string;
  /** 这个 run_agent 调用派出的子 run，配对后回填。 */
  spawned?: string;
};

export type TraceNode = {
  id: string;
  kind: "turn" | "run" | "step";
  parent?: string;
  label?: string;
  seq: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  usage?: Usage;
  status?: "completed" | "capped" | "failed" | "cancelled" | "open";
  cap?: string;
  children: TraceNode[];
  calls: TraceCall[];
};

export type TraceTree = {
  session: string;
  turn: string;
  question: string;
  root: TraceNode;
  totals: { durationMs?: number; usage?: Usage; runs: number; tools: number; steps: number };
  /** 数据不全、或由推断得来的部分，逐条记下，不假装完整。 */
  incomplete: string[];
};

type Mutable = { -readonly [K in keyof Usage]: Usage[K] };

/** 一个会话日志里可能有多轮，所以返回树的数组。 */
export function buildTrace(envelopes: readonly EventEnvelope[], session = ""): TraceTree[] {
  const byTurn = new Map<string, EventEnvelope[]>();
  for (const envelope of envelopes) {
    if (envelope.turn === undefined) continue;
    const list = byTurn.get(envelope.turn) ?? [];
    list.push(envelope);
    byTurn.set(envelope.turn, list);
  }
  return [...byTurn]
    .sort((a, b) => (a[1][0]?.seq ?? 0) - (b[1][0]?.seq ?? 0))
    .map(([turn, list]) => buildOne(turn, list, session || list[0]?.session || ""));
}

const START = "turn.started";

function buildOne(turn: string, list: EventEnvelope[], session: string): TraceTree {
  const events = [...list].sort((a, b) => a.seq - b.seq);
  const incomplete: string[] = [];
  const first = events[0];
  const questionEvent = events.find((e) => e.event.type === START);
  const question = questionEvent?.event.type === START ? questionEvent.event.question : "";
  const root: TraceNode = {
    id: turn,
    kind: "turn",
    seq: first?.seq ?? 0,
    startedAt: first?.ts ?? "",
    children: [],
    calls: [],
  };

  // ── ② 按 run 建节点，parent 挂树 ──
  const runs = new Map<string, TraceNode>();
  const runOf = (id: string, parent: string | undefined, envelope: EventEnvelope): TraceNode => {
    const existing = runs.get(id);
    if (existing) return existing;
    const node: TraceNode = {
      id,
      kind: "run",
      ...(parent ? { parent } : {}),
      seq: envelope.seq,
      startedAt: envelope.ts,
      children: [],
      calls: [],
    };
    runs.set(id, node);
    const holder = parent ? runs.get(parent) : undefined;
    (holder ?? root).children.push(node);
    if (parent && !holder) incomplete.push(`run ${id} 的 parent ${parent} 没有对应节点，挂到轮次根`);
    return node;
  };
  // 主 run 由 agent.started 创建；没有 started 的 run 兜底创建一个。
  for (const envelope of events) {
    if (envelope.event.type !== "agent.started" || !envelope.run) continue;
    const node = runOf(envelope.run, envelope.parent, envelope);
    node.label = envelope.event.label ?? envelope.event.agent;
  }
  const ensureRun = (id: string, envelope: EventEnvelope): TraceNode =>
    runOf(id, id.endsWith(".main") ? undefined : envelope.parent, envelope);

  // ── ③ 按 call 配对工具起止 ──
  const calls = new Map<string, TraceCall>();
  const ownerOf = new Map<string, TraceNode>();
  for (const envelope of events) {
    const { event } = envelope;
    if (!envelope.run) continue;
    const run = ensureRun(envelope.run, envelope);
    if (event.type === "tool.called") {
      const item: TraceCall = {
        call: event.call,
        name: event.name,
        ...(event.label ? { label: event.label } : {}),
        ...(event.kind ? { kind: event.kind } : {}),
        status: "open",
        seq: envelope.seq,
        startedAt: envelope.ts,
      };
      calls.set(event.call, item);
      // 优先用 L2 的 step 字段；没有就挂到 run 上，④ 再分段。
      ownerOf.set(event.call, run);
      run.calls.push(item);
      continue;
    }
    if (event.type !== "tool.completed" && event.type !== "tool.failed") continue;
    const item = calls.get(event.call);
    if (!item) {
      incomplete.push(`工具 ${event.call} 只有结束事件，没有 tool.called`);
      continue;
    }
    item.status = event.type === "tool.failed" ? "failed" : "ok";
    item.endedAt = envelope.ts;
    const given = (event as { durationMs?: number }).durationMs;
    const elapsed = given ?? wallMs(item.startedAt, envelope.ts);
    if (elapsed !== undefined) item.durationMs = elapsed;
    if (given === undefined) incomplete.push(`工具 ${event.call} 的耗时由墙钟 ts 推断（无 durationMs）`);
    if (event.type === "tool.completed") {
      item.chars = event.chars;
      if (event.evidence) item.evidence = event.evidence;
    }
  }
  for (const item of calls.values()) {
    if (item.status === "open") incomplete.push(`工具 ${item.call} 没有结束事件（可能被拦截或轮次中断）`);
  }

  // ── ④ 切 step：model.step.completed 是边界，L2 的 step 字段优先 ──
  let infers = 0;
  const steps = new Map<string, Map<number, TraceNode>>();
  const stepOf = (run: TraceNode, index: number, envelope: EventEnvelope): TraceNode => {
    let byIndex = steps.get(run.id);
    if (!byIndex) {
      byIndex = new Map();
      steps.set(run.id, byIndex);
    }
    const existing = byIndex.get(index);
    if (existing) return existing;
    const node: TraceNode = {
      id: `${run.id}.step${index}`,
      kind: "step",
      parent: run.id,
      label: `step ${index}`,
      seq: envelope.seq,
      startedAt: envelope.ts,
      children: [],
      calls: [],
    };
    byIndex.set(index, node);
    run.children.push(node);
    return node;
  };
  const current = new Map<string, TraceNode>();
  for (const envelope of events) {
    if (!envelope.run) continue;
    const run = ensureRun(envelope.run, envelope);
    const { event } = envelope;
    if (event.type === "model.step.completed") {
      const given = (event as { step?: number }).step;
      const index = given ?? steps.get(run.id)?.size ?? 0;
      if (given === undefined) infers++;
      const node = stepOf(run, index, envelope);
      node.usage = add(node.usage, event.usage);
      if (event.setAside) node.usage = add(node.usage, event.setAside);
      const givenMs = (event as { durationMs?: number }).durationMs;
      if (givenMs !== undefined) node.durationMs = givenMs;
      node.endedAt = envelope.ts;
      run.usage = add(run.usage, event.usage);
      if (event.setAside) run.usage = add(run.usage, event.setAside);
      current.set(run.id, node);
      continue;
    }
    if (event.type !== "tool.called") continue;
    const item = calls.get(event.call);
    if (!item) continue;
    const given = (event as { step?: number }).step;
    const target = given !== undefined ? stepOf(run, given, envelope) : (current.get(run.id) ?? undefined);
    if (!target) continue;
    // 从原 run.calls 挪到对应 step.calls。
    const at = run.calls.indexOf(item);
    if (at >= 0) run.calls.splice(at, 1);
    target.calls.push(item);
    ownerOf.set(item.call, target);
  }
  if (infers) incomplete.push(`${infers} 个 step 边界由 model.step.completed 顺序推断（无 step 字段）`);

  // agent.started.call 把子 run 挂到发起它的 run_agent 调用所在的 step 下。
  for (const envelope of events) {
    if (envelope.event.type !== "agent.started" || !envelope.run) continue;
    const started = envelope.event;
    if (!started.call) continue;
    const item = calls.get(started.call);
    if (!item) continue;
    item.spawned = envelope.run;
    const child = runs.get(envelope.run);
    const step = ownerOf.get(started.call);
    if (!child || !step || step === child || step.kind !== "step") continue;
    const from = child.parent ? runs.get(child.parent) : root;
    const holder = from ?? root;
    const at = holder.children.indexOf(child);
    if (at >= 0) holder.children.splice(at, 1);
    step.children.push(child);
  }

  // ── ⑤ 状态、耗时与汇总 ──
  for (const envelope of events) {
    const { event } = envelope;
    if (event.type === "turn.completed" || event.type === "turn.cancelled" || event.type === "turn.failed") {
      root.status =
        event.type === "turn.completed"
          ? "completed"
          : event.type === "turn.cancelled"
            ? "cancelled"
            : "failed";
      root.endedAt = envelope.ts;
      if (event.type === "turn.completed") {
        root.usage = event.usage;
        root.durationMs = event.durationMs;
      }
      continue;
    }
    if (!envelope.run) continue;
    const node = runs.get(envelope.run);
    if (!node) continue;
    if (event.type === "agent.completed" || event.type === "agent.capped" || event.type === "agent.failed") {
      node.status =
        event.type === "agent.completed" ? "completed" : event.type === "agent.capped" ? "capped" : "failed";
      node.endedAt = envelope.ts;
      if (event.type === "agent.capped") node.cap = event.cap;
      const given = (event as { durationMs?: number }).durationMs;
      const elapsed = given ?? wallMs(node.startedAt, envelope.ts);
      if (elapsed !== undefined) node.durationMs = elapsed;
      if (given === undefined) incomplete.push(`run ${node.id} 的耗时由墙钟 ts 推断（无 durationMs）`);
    }
  }
  for (const [id, node] of runs) {
    if (!node.status) {
      incomplete.push(`run ${id} 没有终止事件，按未完成标注`);
      node.status = "open";
    }
  }
  if (!root.status) {
    incomplete.push(`轮次 ${turn} 没有终止事件，按未完成标注`);
    root.status = "open";
  }

  const allCalls = [...calls.values()];
  return {
    session,
    turn,
    question,
    root,
    totals: {
      ...(root.durationMs !== undefined ? { durationMs: root.durationMs } : {}),
      ...(root.usage ? { usage: root.usage } : {}),
      runs: runs.size,
      tools: allCalls.length,
      steps: [...steps.values()].reduce((sum, byIndex) => sum + byIndex.size, 0),
    },
    incomplete: summarize(incomplete),
  };
}

/** 同类提示只留一条带计数，别让「每个工具都缺 durationMs」刷掉真正的异常。 */
function summarize(notes: string[]): string[] {
  const unique = [...new Set(notes)];
  const wall = unique.filter((note) => note.includes("的耗时由墙钟 ts 推断"));
  const stepped = unique.filter((note) => note.includes("边界由 model.step.completed 顺序推断"));
  const rest = unique.filter(
    (note) =>
      !note.includes("的耗时由墙钟 ts 推断") && !note.includes("边界由 model.step.completed 顺序推断"),
  );
  return [
    ...(wall.length ? [`${wall.length} 处耗时由墙钟 ts 推断（无 durationMs）`] : []),
    ...(stepped.length
      ? [`${stepped.length} 轮 step 边界由 model.step.completed 顺序推断（无 step 字段）`]
      : []),
    ...rest,
  ];
}

function add(total: Usage | undefined, step: Usage): Usage {
  const out: Mutable = {
    inputTokens: (total?.inputTokens ?? 0) + step.inputTokens,
    outputTokens: (total?.outputTokens ?? 0) + step.outputTokens,
  };
  for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const value = (total?.[key] ?? 0) + (step[key] ?? 0);
    if (value) out[key] = value;
  }
  return out;
}

function wallMs(from: string, to: string): number | undefined {
  const a = Date.parse(from);
  const b = Date.parse(to);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : undefined;
}

// ── 输入 ──

/** 会话 id 或 .jsonl 文件路径 → 事件信封数组。 */
export async function readEnvelopes(source: string, home: string): Promise<EventEnvelope[]> {
  const path =
    source.endsWith(".jsonl") || source.includes("/") ? source : join(home, SESSIONS_DIR, `${source}.jsonl`);
  const values = await readLog(path);
  const out: EventEnvelope[] = [];
  for (const value of values) {
    if (!isRecord(value)) continue;
    const raw = value.kind === "event" ? value.envelope : value;
    const parsed = parseEnvelope(raw);
    if (parsed.ok && parsed.value) out.push(parsed.value);
  }
  return out;
}

/** headless --jsonl 的管道/文本：一行一个完整信封。 */
export function parseJsonl(text: string): EventEnvelope[] {
  const out: EventEnvelope[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = parseEnvelope(raw);
    if (parsed.ok && parsed.value) out.push(parsed.value);
  }
  return out;
}

export async function readSource(source: string | undefined, home: string): Promise<EventEnvelope[]> {
  if (source) return readEnvelopes(source, home);
  return parseJsonl(await text(process.stdin));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// ── 输出 ──

const MAX_CALLS = 4;

export function renderTree(trees: readonly TraceTree[]): string {
  const lines: string[] = [];
  for (const tree of trees) {
    lines.push(
      `${tree.turn}  「${clip(tree.question, 52)}」  ${describe(tree.root)}  [${tree.root.status ?? "open"}]`,
    );
    lines.push(...renderChildren(tree.root.children, ""));
    lines.push(
      `合计 ${tree.totals.runs} 个 run / ${tree.totals.steps} 步 / ${tree.totals.tools} 次调用` +
        (tree.root.usage ? ` / ${tokens(tree.root.usage)}` : "") +
        (tree.root.durationMs !== undefined ? ` / ${ms(tree.root.durationMs)}` : ""),
    );
    if (tree.incomplete.length) {
      lines.push(`incomplete (${tree.incomplete.length})：`);
      for (const note of tree.incomplete.slice(0, 6)) lines.push(`  - ${note}`);
      if (tree.incomplete.length > 6) lines.push(`  …还有 ${tree.incomplete.length - 6} 条`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderChildren(nodes: readonly TraceNode[], prefix: string): string[] {
  const lines: string[] = [];
  nodes.forEach((node, index) => {
    const last = index === nodes.length - 1;
    const branch = last ? "└─" : "├─";
    const next = prefix + (last ? "   " : "│  ");
    lines.push(`${prefix}${branch} ${labelOf(node)}  ${describe(node)}${badge(node)}`);
    const shown = node.calls.slice(0, MAX_CALLS);
    shown.forEach((call, at) => {
      const callLast = at === shown.length - 1 && node.children.length === 0;
      lines.push(`${next}${callLast ? "└─" : "├─"} ${callLine(call)}`);
    });
    if (node.calls.length > MAX_CALLS)
      lines.push(
        `${next}${node.children.length ? "├─" : "└─"} …还有 ${node.calls.length - MAX_CALLS} 个调用`,
      );
    lines.push(...renderChildren(node.children, next));
  });
  return lines;
}

function labelOf(node: TraceNode): string {
  if (node.kind === "step") return node.label ?? `step`;
  return `${node.id}${node.label ? ` (${node.label})` : ""}`;
}

function callLine(call: TraceCall): string {
  const name = call.label && call.label !== call.name ? `${call.name} ${clip(call.label, 34)}` : call.name;
  const bits = [name, call.status === "open" ? "未结束" : call.status];
  if (call.durationMs !== undefined) bits.push(ms(call.durationMs));
  if (call.chars !== undefined) bits.push(`${call.chars} 字符`);
  if (call.spawned) bits.push(`→ ${call.spawned}`);
  return bits.join("  ");
}

function describe(node: TraceNode): string {
  const parts: string[] = [];
  if (node.durationMs !== undefined) parts.push(ms(node.durationMs));
  if (node.usage) parts.push(tokens(node.usage));
  return parts.join(" / ") || "—";
}

function badge(node: TraceNode): string {
  if (node.status === "capped") return `  [capped${node.cap ? `: ${node.cap}` : ""}]`;
  if (node.status === "failed") return "  [failed]";
  if (node.status === "open") return "  [未完成]";
  return "";
}

function ms(value: number): string {
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.floor(value / 60_000)}m${Math.round((value % 60_000) / 1000)}s`;
}

function tokens(usage: Usage): string {
  const total = usage.inputTokens + usage.outputTokens;
  return total >= 10_000 ? `${(total / 10_000).toFixed(1)} 万 token` : `${total} token`;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean || "(无问题文本)";
}

/** 单文件、零外部依赖、明暗主题自适应的 HTML。 */
export function renderHtml(trees: readonly TraceTree[]): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Trace 聚合视图</title><style>
:root{--fg:#1f2328;--muted:#59636e;--border:#d0d7de;--card:#fff;--bg:#f6f8fa;--run:#ddf4ff;--step:#f6f8fa;--warn:#fff8c5}
@media(prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#9198a1;--border:#3d444d;--card:#161b22;--bg:#0d1117;--run:#122d44;--step:#161b22;--warn:#2b2412}}
body{margin:0;padding:24px;background:var(--bg);color:var(--fg);font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
h1{font-size:18px;font-weight:500;margin:0 0 4px}h2{font-size:15px;font-weight:500;margin:24px 0 8px}
.meta{color:var(--muted);font-size:12px;margin-bottom:20px}
.turn{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px;margin-bottom:20px}
.node{border-left:2px solid var(--border);padding-left:14px;margin:6px 0}
.head{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.name{font-weight:500}.num{color:var(--muted);font-size:12px;font-family:ui-monospace,Menlo,monospace}
.tag{font-size:11px;border:1px solid var(--border);border-radius:10px;padding:0 7px;color:var(--muted)}
.capped{background:var(--warn);color:var(--fg)}
.run{background:var(--run);border-radius:8px;padding:6px 10px;margin:6px 0}
.step{background:var(--step);border-radius:6px;padding:4px 8px;margin:4px 0}
.call{color:var(--muted);font-size:12px;padding-left:12px;font-family:ui-monospace,Menlo,monospace}
.notes{color:var(--muted);font-size:12px;margin-top:10px;border-top:1px dashed var(--border);padding-top:8px}
details{margin:0}summary{cursor:pointer}
</style></head><body>
<h1>Trace 聚合视图</h1><div class="meta">${trees.length} 轮 · 由 append-only 事件流聚合 · 只含结构信息，不含正文</div>
${trees.map(htmlTree).join("\n")}
</body></html>`;
}

function htmlTree(tree: TraceTree): string {
  return `<section class="turn"><h2>${esc(tree.turn)} · ${esc(clip(tree.question, 80))}</h2>
<div class="meta">${esc(describe(tree.root))} · ${tree.totals.runs} 个 run · ${tree.totals.steps} 步 · ${tree.totals.tools} 次调用 · ${esc(tree.root.status ?? "open")}</div>
${tree.root.children.map(htmlNode).join("\n")}
${tree.incomplete.length ? `<div class="notes">数据不全与推断 (${tree.incomplete.length})：<br>${tree.incomplete.map(esc).join("<br>")}</div>` : ""}
</section>`;
}

function htmlNode(node: TraceNode): string {
  return `<div class="node ${node.kind}"><details ${node.kind === "turn" || node.kind === "run" ? "open" : ""}>
<summary><span class="head"><span class="name">${esc(labelOf(node))}</span><span class="num">${esc(describe(node))}</span>${node.status === "capped" ? `<span class="tag capped">capped${node.cap ? `: ${esc(node.cap)}` : ""}</span>` : ""}${node.status === "open" ? '<span class="tag">未完成</span>' : ""}</span></summary>
${node.calls.map((c) => `<div class="call">${esc(callLine(c))}</div>`).join("\n")}
${node.children.map(htmlNode).join("\n")}
</details></div>`;
}

function esc(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
