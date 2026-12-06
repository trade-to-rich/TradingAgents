#!/usr/bin/env node
// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把一次 agent 运行的事件流，写成一份人类可读的执行轨迹日志。
 *
 * 输入是 CLI 的 `--json` 输出（每行一个事件），输出是一份 Markdown 轨迹，记录：
 *   · 主 agent 和每个子 agent 何时启动、用什么模型、何时结束
 *   · 每一步调用了哪个工具、参数是什么、花了多久、成功还是失败
 *   · 每轮的 token 用量
 *
 * token 级的流式增量（model.text.delta / model.reasoning.delta）会被丢弃 —— 它们有几百上千条，
 * 写进日志只会把有用的结构淹掉。需要完整原文时看 `--json` 的原始输出。
 *
 * 用法：
 *   ./logs.sh "分析 QQQ"          # 跑一次，同时写日志和打印答案
 *   ./logs.sh --dir logs "..."    # 指定日志目录
 */
import { spawn } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DEFAULT_DIR = join(ROOT, "logs");

/** 一个事件信封，形状同 CLI 的 --json 输出。 */
type Envelope = {
  v: number;
  seq: number;
  ts: string;
  session: string;
  turn: string;
  run?: string;
  event: { type: string } & Record<string, unknown>;
};

/** 一个工具调用：开始时记一条，结束时补齐结果。 */
type Call = {
  name: string;
  label: string;
  kind?: string;
  args: unknown;
  startedAt: number;
  endedAt?: number;
  failed?: string;
};

/** 一个 agent 运行（主 agent 或子 agent）。 */
type Run = {
  agent: string;
  label?: string;
  tier: string;
  model: string;
  startedAt: number;
  endedAt?: number;
  outcome?: "completed" | "capped" | "failed";
  report?: string;
  calls: Call[];
};

/** 整轮对话的轨迹。 */
type Trace = {
  session: string;
  turn: string;
  question: string;
  startedAt: number;
  endedAt?: number;
  runs: Run[];
  /** 不属于任何子 run 的工具调用（主 agent 自己的）。 */
  mainCalls: Call[];
  usage: { input?: number; output?: number; reasoning?: number; cacheRead?: number };
  plan?: unknown;
  errors: string[];
};

/** 时间戳的短形式，日志里读起来不费劲。 */
function clock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 23);
}

/** 毫秒数写成 "1.2s" 或 "340ms"。 */
function duration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/** 参数压成一行：太长就截断，只留能认出这是什么调用的部分。 */
function shortArgs(args: unknown, width = 160): string {
  let text: string;
  try {
    text = JSON.stringify(args) ?? "";
  } catch {
    text = String(args);
  }
  return text.length > width ? `${text.slice(0, width)}…` : text;
}

/** 工具结果压成一行摘要：优先用结果里的 summary 或第一行文字。 */
function _shortResult(event: Record<string, unknown>): string {
  for (const key of ["summary", "label", "text", "message"]) {
    const value = event[key];
    if (typeof value === "string" && value.trim()) {
      const one = value.replace(/\s+/g, " ").trim();
      return one.length > 200 ? `${one.slice(0, 200)}…` : one;
    }
  }
  return "";
}

/** 从事件流里拼出一份轨迹。 */
export function buildTrace(lines: string[]): Trace | undefined {
  let trace: Trace | undefined;
  const runOf = new Map<string, Run>();
  const callOf = new Map<string, Call>();

  for (const raw of lines) {
    const text = raw.trim();
    if (!text.startsWith("{")) continue;
    let envelope: Envelope;
    try {
      envelope = JSON.parse(text) as Envelope;
    } catch {
      continue;
    }
    const { event } = envelope;
    const at = Date.parse(envelope.ts);

    switch (event.type) {
      case "turn.started": {
        trace = {
          session: envelope.session,
          turn: envelope.turn,
          question: String(event.question ?? ""),
          startedAt: at,
          runs: [],
          mainCalls: [],
          usage: {},
          errors: [],
        };
        break;
      }
      case "agent.started": {
        if (!trace) break;
        const run: Run = {
          agent: String(event.agent ?? "agent"),
          tier: String(event.tier ?? ""),
          model: String(event.model ?? ""),
          startedAt: at,
          calls: [],
        };
        if (typeof event.label === "string") run.label = event.label;
        trace.runs.push(run);
        if (envelope.run) runOf.set(envelope.run, run);
        break;
      }
      case "agent.completed":
      case "agent.capped":
      case "agent.failed": {
        const run = envelope.run ? runOf.get(envelope.run) : undefined;
        if (!run) break;
        run.endedAt = at;
        run.outcome =
          event.type === "agent.completed"
            ? "completed"
            : event.type === "agent.capped"
              ? "capped"
              : "failed";
        if (typeof event.report === "string") run.report = event.report;
        if (run.outcome === "failed" && trace) {
          const error = event.error as { message?: string } | undefined;
          trace.errors.push(`${run.agent}: ${error?.message ?? "失败"}`);
        }
        break;
      }
      case "tool.called": {
        if (!trace) break;
        const call: Call = {
          name: String(event.name ?? ""),
          label: String(event.label ?? ""),
          args: event.args,
          startedAt: at,
        };
        if (typeof event.kind === "string") call.kind = event.kind;
        const owner = envelope.run ? runOf.get(envelope.run) : undefined;
        // 主 agent 的调用单列：子 agent 的调用归它自己，读的时候才分得清是谁在干活
        if (owner && !isMain(owner, trace)) owner.calls.push(call);
        else trace.mainCalls.push(call);
        if (event.call) callOf.set(String(event.call), call);
        break;
      }
      case "tool.completed":
      case "tool.failed": {
        const call = event.call ? callOf.get(String(event.call)) : undefined;
        if (!call) break;
        call.endedAt = at;
        if (event.type === "tool.failed") {
          const error = event.error as { message?: string } | undefined;
          call.failed = error?.message ?? "失败";
        }
        break;
      }
      case "usage.updated": {
        if (!trace) break;
        const usage = event.usage as Record<string, number | undefined> | undefined;
        if (usage) {
          // 只在事件带来新值时才覆盖：usage.updated 是累计值，省略的字段表示没变
          for (const [key, field] of [
            ["inputTokens", "input"],
            ["outputTokens", "output"],
            ["reasoningTokens", "reasoning"],
            ["cacheReadTokens", "cacheRead"],
          ] as const) {
            const value = usage[key];
            if (typeof value === "number") trace.usage[field] = value;
          }
        }
        break;
      }
      case "plan.updated": {
        if (trace) trace.plan = event.plan ?? event.steps;
        break;
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled": {
        if (!trace) break;
        trace.endedAt = at;
        if (event.type === "turn.failed") {
          const error = event.error as { message?: string } | undefined;
          trace.errors.push(error?.message ?? "本轮失败");
        }
        break;
      }
      default:
        // model.*.delta 等流式事件：有意忽略，见文件头的说明
        break;
    }
  }
  return trace;
}

/** 第一个 run 是主 agent，其余是它委派出去的。 */
function isMain(run: Run, trace: Trace): boolean {
  return trace.runs[0] === run;
}

/** 工具调用写成一行。 */
function callLine(call: Call, indent: string): string {
  const took = call.endedAt ? ` · ${duration(call.endedAt - call.startedAt)}` : "";
  const status = call.failed ? ` · ❌ ${call.failed}` : call.endedAt ? " · ✓" : " · 未完成";
  return `${indent}- \`${call.name}\` ${call.label || shortArgs(call.args)}${took}${status}`;
}

/** 把轨迹渲染成 Markdown。 */
export function render(trace: Trace): string {
  const out: string[] = [];
  const started = trace.startedAt;
  const elapsed = trace.endedAt ? duration(trace.endedAt - started) : "未结束";

  out.push(`# ${trace.question}`);
  out.push("");
  out.push(`- 会话：\`${trace.session}\` · 轮次：\`${trace.turn}\``);
  out.push(`- 开始：${new Date(started).toLocaleString("zh-CN")} · 总耗时：${elapsed}`);
  out.push(
    `- 用量：输入 ${trace.usage.input ?? "?"} · 输出 ${trace.usage.output ?? "?"}` +
      `${trace.usage.reasoning ? ` · 推理 ${trace.usage.reasoning}` : ""}` +
      `${trace.usage.cacheRead ? ` · 缓存读 ${trace.usage.cacheRead}` : ""}`,
  );
  out.push("");

  for (const [at, run] of trace.runs.entries()) {
    const isMainRun = at === 0;
    const took = run.endedAt ? duration(run.endedAt - run.startedAt) : "未结束";
    const mark =
      run.outcome === "completed"
        ? "✓"
        : run.outcome === "capped"
          ? "⚠ 触顶"
          : run.outcome === "failed"
            ? "❌"
            : "…";
    out.push(
      `## ${isMainRun ? "主 agent" : "子 agent"}：${run.label ?? run.agent}` +
        `（${run.tier}，${run.model}） ${mark}`,
    );
    out.push("");
    out.push(`${clock(run.startedAt)} 启动 · 耗时 ${took} · ${run.calls.length} 次工具调用`);
    out.push("");

    if (run.calls.length > 0) {
      for (const call of run.calls) out.push(callLine(call, ""));
      out.push("");
    } else if (!isMainRun) {
      out.push("（这个子 agent 没有调用工具）");
      out.push("");
    }
  }

  if (trace.mainCalls.length > 0) {
    out.push("## 主 agent 自己调用的工具");
    out.push("");
    for (const call of trace.mainCalls) out.push(callLine(call, ""));
    out.push("");
  }

  const total = trace.runs.reduce((sum, run) => sum + run.calls.length, 0) + trace.mainCalls.length;
  out.push("## 汇总");
  out.push("");
  out.push(
    `- agent 运行次数：${trace.runs.length}（主 ${Math.min(1, trace.runs.length)} + 子 ${Math.max(0, trace.runs.length - 1)}）`,
  );
  out.push(`- 工具调用总数：${total}`);
  const failed = [...trace.mainCalls, ...trace.runs.flatMap((run) => run.calls)].filter((c) => c.failed);
  if (failed.length > 0) {
    out.push(`- 失败调用：${failed.length} 次（${failed.map((c) => c.name).join(", ")}）`);
  }
  if (trace.errors.length > 0) {
    out.push(`- 错误：${trace.errors.join("；")}`);
  }
  out.push("");

  return out.join("\n");
}

/** 文件名：时间 + 问题摘要，方便之后翻找。 */
export function fileName(trace: Trace): string {
  const stamp = new Date(trace.startedAt)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "")
    .replace("T", "-");
  const slug = trace.question
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${stamp}-${slug || "run"}.md`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let dir = DEFAULT_DIR;
  const questionParts: string[] = [];
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at] as string;
    if (arg === "--dir") {
      dir = resolve(argv[at + 1] as string);
      at += 1;
    } else {
      questionParts.push(arg);
    }
  }
  const question = questionParts.join(" ").trim();
  if (!question) {
    console.error('用法：logs.sh "你的问题"');
    process.exit(2);
  }

  // 跑一次 agent，读它的事件流
  const lines: string[] = [];
  const child = spawn(
    resolve(ROOT, "node_modules/.bin/bun"),
    ["src/cli/main.tsx", "-p", question, "--json"],
    { cwd: ROOT, env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
  );

  let buffer = "";
  child.stdout.on("data", (data: Buffer) => {
    buffer += data.toString();
    const parts = buffer.split("\n");
    buffer = parts.pop() ?? "";
    lines.push(...parts);
  });

  let stderrText = "";
  child.stderr.on("data", (data: Buffer) => {
    stderrText += data.toString();
  });

  const code = await new Promise<number>((resolvePromise) => {
    child.on("close", (exitCode) => resolvePromise(exitCode ?? 1));
  });
  if (buffer) lines.push(buffer);

  const trace = buildTrace(lines);
  if (!trace) {
    console.error("没有抓到事件流，agent 可能没启动。stderr 摘录：");
    console.error(stderrText.trim().slice(0, 800));
    process.exit(1);
  }

  await mkdir(dir, { recursive: true });
  const path = join(dir, fileName(trace));
  await writeFile(path, render(trace), "utf8");

  // 同时往一份总的索引里追加一行，翻历史时不用一个个打开
  const index = join(dir, "index.md");
  const relative = fileName(trace);
  await appendFile(
    index,
    `- ${new Date(trace.startedAt).toLocaleString("zh-CN")} · [${trace.question}](${encodeURI(relative)})` +
      ` · ${trace.runs.length} agent / ${trace.runs.reduce((s, r) => s + r.calls.length, 0) + trace.mainCalls.length} 工具\n`,
    "utf8",
  );

  console.log(`日志已写入：${path}`);
  if (code !== 0) {
    console.error(`agent 退出码 ${code}`);
  }
}

// 被 to-feishu.ts 当模块导入时不执行 main：只有直接 `bun scripts/trace-log.ts` 才跑
if (process.argv[1]?.includes("trace-log")) await main();
