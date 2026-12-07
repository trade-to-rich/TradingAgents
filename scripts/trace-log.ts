#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把一次 agent 运行的全过程写成一份详细调用日志。
 *
 * 数据来源是会话文件（`~/.tauric/tradingagents/sessions/<id>.jsonl`），不是 CLI 的 `--json`
 * 事件流 —— 事件流只给摘要（`summary` + `chars`），而会话文件里存着：
 *
 *   · 每一轮完整的对话：模型说了什么、调了哪个工具、参数是什么、工具返回的原文
 *   · 模型的推理过程（reasoning）
 *   · 每次工具调用的完整结果（evidence 记录，含 preview 与 provenance）
 *
 * 日志按「轮次 → 步骤」展开，每一步列出：推理、工具调用（完整参数）、工具返回（完整内容）、
 * 模型正文。这是排查"它为什么这么做"的依据。
 *
 * 用法（平时由 start.sh 自动调用，不用单独跑）：
 *   ./logs.sh "分析 QQQ"            # 跑一次并写日志
 *   ./logs.sh --dir /tmp/x "..."    # 换目录
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DEFAULT_DIR = join(ROOT, "logs");
/** 会话存在这里：`<home>/.tauric/tradingagents/sessions`。 */
const SESSIONS = join(homedir(), ".tauric", "tradingagents", "sessions");

type Record_ = { kind: string; [key: string]: unknown };

type Evidence = {
  id: string;
  turn?: string;
  run?: string;
  tool?: string;
  args?: unknown;
  label?: string;
  preview?: string;
  provenance?: { source?: string; subject?: string; as_of?: string };
  bytes?: number;
};

/** 一轮对话里的一条消息，形状同引擎的 turn 记录。 */
type Message =
  | { role: "user"; text: string }
  | { role: "assistant"; parts: Part[] }
  | { role: "tool"; results: ToolResult[] };

type Part =
  | { type: "reasoning"; text: string }
  | { type: "text"; text: string }
  | { type: "tool-call"; callId: string; name: string; args: unknown };

type ToolResult = { callId: string; name: string; output: string; evidence?: string };

type Turn = {
  turn: string;
  model?: string;
  status?: string;
  tokens?: number;
  added: Message[];
};

/** 日志里的一步：模型的推理 → 工具调用 → 工具返回。 */
type Step = {
  reasoning?: string;
  calls: { callId: string; name: string; args: unknown }[];
  results: ToolResult[];
  text?: string;
};

type Trace = {
  session: string;
  startedAt: number;
  model: string;
  question: string;
  turns: { turn: string; tokens?: number; steps: Step[]; answer?: string }[];
  evidence: Map<string, Evidence>;
  /**
   * 子 agent 的工具调用，按 run 分组（`t1.macro.1`、`t1.quant.2`）。
   *
   * 子 agent 在独立的上下文里跑，它的工具调用不进主对话的 turn.added，只留下 evidence
   * 记录，靠 `run` 字段区分是谁调用的。不读这些，日志里子 agent 就是一团黑箱 ——
   * 明明派了三个 agent 干活，却只看到三次 run_agent 调用。
   */
  subAgents: { run: string; agent: string; calls: { tool: string; label?: string; args?: unknown }[] }[];
};

/** 缩进多行文本：日志里的长内容要能一眼看出层级。 */
function block(text: string): string[] {
  return text.trim().split("\n");
}

/** JSON 展开成多行，读参数用；单行能放下就不展开。 */
function pretty(value: unknown): string[] {
  let text: string;
  try {
    text = JSON.stringify(value, null, 2) ?? "null";
  } catch {
    text = String(value);
  }
  if (!text.includes("\n") && text.length <= 120) return [text];
  return text.split("\n");
}

/** 读出所有会话文件，最新的在前。 */
async function sessionFiles(): Promise<{ id: string; mtime: number }[]> {
  let names: string[];
  try {
    names = await readdir(SESSIONS);
  } catch {
    return [];
  }
  const files = names.filter((name) => name.endsWith(".jsonl"));
  const answered = await Promise.all(
    files.map(async (name) => {
      const info = await stat(join(SESSIONS, name));
      return { id: name.slice(0, -6), mtime: info.mtimeMs };
    }),
  );
  return answered.sort((a, b) => b.mtime - a.mtime);
}

/** 把一个会话文件读成记录。 */
async function readSession(sessionId: string): Promise<Record_[]> {
  const text = await readFile(join(SESSIONS, `${sessionId}.jsonl`), "utf8");
  const out: Record_[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      out.push(JSON.parse(trimmed) as Record_);
    } catch {
      // 半行（正在写入）就跳过
    }
  }
  return out;
}

/** 从记录里拼出一次运行的轨迹。 */
function buildTrace(sessionId: string, records: Record_[]): Trace | undefined {
  const head = records.find((record) => record.kind === "session");
  const evidence = new Map<string, Evidence>();
  for (const record of records) {
    if (record.kind === "evidence") {
      const entry = record as unknown as Evidence;
      if (entry.id) evidence.set(entry.id, entry);
    }
  }

  const turns: Trace["turns"] = [];
  let model = "";
  let question = "";
  for (const record of records) {
    if (record.kind !== "turn") continue;
    const turn = record as unknown as Turn;
    if (turn.model) model = turn.model;

    const steps: Step[] = [];
    let answer: string | undefined;
    for (const message of turn.added ?? []) {
      if (message.role === "user") {
        if (!question) question = message.text;
        continue;
      }
      if (message.role === "assistant") {
        const parts = message.parts ?? [];
        const step: Step = { calls: [], results: [] };
        for (const part of parts) {
          if (part.type === "reasoning") step.reasoning = part.text;
          else if (part.type === "text") step.text = part.text;
          else if (part.type === "tool-call") {
            step.calls.push({ callId: part.callId, name: part.name, args: part.args });
          }
        }
        if (step.calls.length === 0 && step.text) answer = step.text;
        if (step.reasoning || step.text || step.calls.length > 0) steps.push(step);
      } else if (message.role === "tool") {
        const results = message.results ?? [];
        // 结果挂到发起它的那一步上
        const target =
          [...steps]
            .reverse()
            .find((step) => step.calls.some((call) => call.callId === results[0]?.callId)) ?? steps.at(-1);
        if (target) target.results.push(...results);
      }
    }
    turns.push({
      turn: turn.turn,
      ...(turn.tokens === undefined ? {} : { tokens: turn.tokens }),
      steps,
      ...(answer ? { answer } : {}),
    });
  }

  // 子 agent 的调用：evidence 里 run 形如 `t1.macro.1`，取倒数第二段当 agent 名；
  // 主 agent 的 run 是 `t1.main`，不在这一类里
  const byRun = new Map<string, { tool: string; label?: string; args?: unknown }[]>();
  for (const record of records) {
    if (record.kind !== "evidence") continue;
    const entry = record as unknown as Evidence;
    const run = entry.run ?? "";
    if (!run || /\\.main$/.test(run)) continue;
    const list = byRun.get(run) ?? [];
    list.push({
      tool: entry.tool ?? "?",
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.args === undefined ? {} : { args: entry.args }),
    });
    byRun.set(run, list);
  }
  const subAgents = [...byRun.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([run, calls]) => {
      const parts = run.split(".");
      // `t1.macro.1` → macro；叫不上名字的用整段 run 标识
      const agent = parts.length >= 3 ? (parts[1] as string) : run;
      return { run, agent, calls };
    });

  if (turns.length === 0) return undefined;
  const created = typeof head?.created === "string" ? head.created : undefined;
  return {
    session: sessionId,
    startedAt: created ? Date.parse(created) : Date.now(),
    model,
    question,
    turns,
    evidence,
    subAgents,
  };
}

/** 渲染成 Markdown。 */
function render(trace: Trace): string {
  const out: string[] = [];

  out.push(`# 执行日志 · ${trace.question || trace.session.slice(-8)}`);
  out.push("");
  out.push(`- 会话：\`${trace.session}\``);
  out.push(`- 开始：${new Date(trace.startedAt).toLocaleString("zh-CN")}`);
  out.push(`- 模型：\`${trace.model || "?"}\``);
  out.push("");

  for (const turn of trace.turns) {
    out.push(`## 轮次 ${turn.turn}${turn.tokens ? `（${turn.tokens} tokens）` : ""}`);
    out.push("");

    for (const [at, step] of turn.steps.entries()) {
      // 模型正文（不是最终答案时，是过渡说明）
      if (step.text && step.calls.length > 0) {
        out.push(`### 步骤 ${at + 1} · 模型说明`);
        out.push("");
        out.push(`> ${block(step.text).join("\n> ")}`);
        out.push("");
      }

      if (step.reasoning) {
        out.push(`### 步骤 ${at + 1} · 推理`);
        out.push("");
        out.push("```");
        out.push(...block(step.reasoning));
        out.push("```");
        out.push("");
      }

      for (const call of step.calls) {
        out.push(`### 步骤 ${at + 1} · 调用工具 \`${call.name}\``);
        out.push("");
        out.push("**参数**");
        out.push("```json");
        out.push(...pretty(call.args));
        out.push("```");
        out.push("");

        const result = step.results.find((item) => item.callId === call.callId);
        if (result) {
          const record = result.evidence ? trace.evidence.get(result.evidence) : undefined;
          const source = record?.provenance?.source;
          const asOf = record?.provenance?.as_of;
          out.push(
            `**返回**${result.evidence ? ` · \`${result.evidence}\`` : ""}` +
              `${source ? ` · 来源 ${source}` : ""}${asOf ? ` · 截至 ${asOf}` : ""}`,
          );
          out.push("```");
          out.push(...block(result.output));
          out.push("```");
          out.push("");
        }
      }
    }

    if (turn.answer) {
      out.push("### 最终答案");
      out.push("");
      out.push(...block(turn.answer));
      out.push("");
    }
  }

  // 子 agent 各自干了什么：主对话里只有 run_agent 那一次调用，
  // 真正取数的过程在这里
  for (const sub of trace.subAgents) {
    out.push(`## 子 agent：${sub.agent}（\`${sub.run}\`）`);
    out.push("");
    out.push(`${sub.calls.length} 次工具调用`);
    out.push("");
    for (const call of sub.calls) {
      const args =
        call.args === undefined ? "" : ` ${pretty(call.args).join(" ").replace(/\s+/g, " ").slice(0, 140)}`;
      out.push(`- \`${call.tool}\`${call.label ? ` ${call.label}` : ""}${args ? ` · ${args.trim()}` : ""}`);
    }
    out.push("");
  }

  const calls = trace.turns.flatMap((turn) => turn.steps.flatMap((step) => step.calls));
  const steps = trace.turns.flatMap((turn) => turn.steps);
  out.push("## 汇总");
  out.push("");
  const subCalls = trace.subAgents.reduce((sum, sub) => sum + sub.calls.length, 0);
  out.push(
    `- 轮次：${trace.turns.length} · 步骤：${steps.length} · 主 agent 工具调用：${calls.length}` +
      (trace.subAgents.length ? ` · 子 agent：${trace.subAgents.length} 个（${subCalls} 次调用）` : ""),
  );
  const names = new Map<string, number>();
  for (const call of calls) names.set(call.name, (names.get(call.name) ?? 0) + 1);
  if (names.size > 0) {
    out.push(`- 工具分布：${[...names.entries()].map(([name, count]) => `${name}×${count}`).join("、")}`);
  }
  const failed = steps.filter((step) => step.calls.length > 0 && step.results.length === 0).length;
  if (failed > 0) out.push(`- 无返回的调用：${failed} 次`);
  out.push("");

  return out.join("\n");
}

/** 文件名：时间 + 会话 id 后 8 位。 */
function fileName(trace: Trace): string {
  const stamp = new Date(trace.startedAt)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
    .replace("T", "-");
  const slug = trace.question
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${stamp}-${slug || trace.session.slice(-8)}.md`;
}

/** 写一份日志，返回路径。 */
export async function writeTraceLog(sessionId: string, dir: string): Promise<string | undefined> {
  const records = await readSession(sessionId);
  const trace = buildTrace(sessionId, records);
  if (!trace) return undefined;

  await mkdir(dir, { recursive: true });
  const name = fileName(trace);
  await writeFile(join(dir, name), render(trace), "utf8");

  const calls = trace.turns.flatMap((turn) => turn.steps.flatMap((step) => step.calls));
  await appendFile(
    join(dir, "index.md"),
    `- ${new Date(trace.startedAt).toLocaleString("zh-CN")} · [${trace.question || sessionId.slice(-8)}](${encodeURI(name)})` +
      ` · ${trace.turns.length} 轮 / ${calls.length} 工具\n`,
    "utf8",
  );
  return join(dir, name);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let dir = DEFAULT_DIR;
  const parts: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] as string;
    if (arg === "--dir") {
      dir = resolve(argv[at + 1] as string);
      at += 1;
    } else {
      parts.push(arg);
    }
  }
  const question = parts.join(" ").trim();
  if (!question) {
    console.error('用法：logs.sh "你的问题"');
    process.exit(2);
  }

  const known = new Set((await sessionFiles()).map((file) => file.id));

  const child = spawn(resolve(ROOT, "node_modules/.bin/bun"), ["src/cli/main.tsx", "-p", question], {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const code = await new Promise<number>((resolvePromise) => {
    child.on("close", (exitCode) => resolvePromise(exitCode ?? 1));
  });

  // 这次新建的会话文件：之前没有的，按修改时间最新的那个
  const after = await sessionFiles();
  const fresh = after.find((file) => !known.has(file.id)) ?? after[0];
  if (!fresh) {
    console.error("没有找到会话文件，日志未生成");
    process.exit(1);
  }
  const written = await writeTraceLog(fresh.id, dir);
  if (written) console.log(`\n日志已写入：${written}`);
  if (code !== 0) process.exit(code);
}

// 被 to-feishu.ts 当模块导入时不执行 main
if (process.argv[1]?.includes("trace-log")) await main();
