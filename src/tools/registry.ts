// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * agent 能调用的工具表，以及一次调用怎么跑：参数按工具自己的 schema 校验、
 * 失败转成模型能据以行动的文字、输出压在字符预算之内。
 *
 * ── 为什么执行流程集中在这里，而不是每个工具自己写 ──
 * 每一步都可能出错（参数不对、工具不存在、被取消、数据源挂了、返回不合契约）。
 * 这些错的处理方式在所有工具里都相同，各写一遍既费事又必然不一致。
 * 集中成一个 execute()，工具作者只需要关心「拿到合法参数后做什么」。
 *
 * ── 为什么 execute 永不抛异常 ──
 * 抛异常会让整轮崩掉，用户什么也拿不到。而工具失败是常见情况，模型需要读到原因
 * 才能下一步换个方式。所以所有失败都变成 CallOutcome 里的文字，唯一「真正的」异常
 * 是进程级问题（那些在更外层处理）。
 */

import { z } from "zod";
import type { JsonValue, Preview, ToolCall, ToolSpec } from "../contracts/index.js";
import { errorText, message, printable } from "../contracts/index.js";
import { CALLS, EVIDENCE } from "../contracts/limits.js";
import { DataError } from "../data/errors.js";
import { dateText, previewOf } from "./preview.js";
import { holdsReference, resolveReferences } from "./references.js";
import { renderResult } from "./render.js";
import { inputSchema, type Tool, type ToolAnswer, type ToolContext, ToolRefusalError } from "./tool.js";
import { shortened, sourceOf } from "./tool-text.js";

/** 调用失败的分类：给时间线上色用；模型读到的是 output 里的话。 */
type CallFailure =
  | "unknown_tool"
  | "invalid_arguments"
  | "cancelled"
  | "failed"
  | "refused"
  | `data_${DataError["kind"]}`;

export type CallOutcome = {
  /** 模型读到的内容（可能是被截断的文本，也可能是错误说明）。 */
  output: string;
  /** 时间线上显示的一行摘要，给人看。 */
  summary: string;
  source?: string;
  /** The full length before any cut. */
  chars: number;
  /** Whether the output was cut to the budget. */
  truncated: boolean;
  failure?: CallFailure;
  /** A data failure's own code, when it has one. */
  code?: string;
  /** 这条结果记录成的编号（e7），后续可被引用。 */
  evidence?: string;
  /** 如果这个调用要结束整次运行，这里是它的收尾语（见 ToolReply）。 */
  ends?: string;
  /** The last date the result's data describes, when its provenance says. */
  asOf?: string;
  /** A few rows of what came back, for people (preview.ts). */
  preview?: Preview;
};

/** 工具自己声明的「参数写错了该怎么改」提示，附在校验失败的消息后面。 */
function hintSuffix(tool: Pick<Tool, "inputHint">): string {
  return tool.inputHint ? ` ${tool.inputHint}` : "";
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const tool of tools) this.add(tool);
  }

  add(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`tool ${tool.name} is registered twice`);
    // 工具参数必须是 JSON 对象。在这里就拒掉非对象，而不是等到真正调用时才发现——
    // 早拒绝的报错更准确，也省掉一次没意义的执行。
    const schema = inputSchema(tool);
    if (schema.type !== "object") throw new Error(`tool ${tool.name} must take an object of arguments`);
    this.tools.set(tool.name, tool);
  }

  /** Every tool registered. */
  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** What the named tool is (data, compute, agent or control), if it is registered. */
  kindOf(name: string): Tool["kind"] | undefined {
    return this.tools.get(name)?.kind;
  }

  /** Whether the named tool still runs once a cap is reached. */
  runsAtCap(name: string): boolean {
    const tool = this.tools.get(name);
    return tool?.kind === "control" && tool.runsAtCap === true;
  }

  /** The specs of the named tools, for a model request. */
  specs(names: readonly string[]): ToolSpec[] {
    return names.map((name) => {
      const tool = this.tools.get(name);
      if (!tool) throw new Error(`unknown tool ${name}`);
      return {
        name: tool.name,
        description: tool.description,
        inputSchema: inputSchema(tool) as { [key: string]: JsonValue },
      };
    });
  }

  /**
   * 把一次调用的参数压成几个字，给人看，长度不超过 LABEL_CHARS。
   *
   * 优先用工具自己的 label；没有就从参数里挑「这个工具真正吃的那些字段」拼起来
   * （分页类参数跳过——after、skip、limit 这些对人没意义）。
   *
   * 引用会先从 evidence 里解读出来，所以标签写的是它指向的标的（NVDA），而不是编号（e7）。
   * 未知工具、或参数对不上时返回空串；任何情况下都不抛异常——标签只是显示用，坏了不该影响调用。
   */
  label(name: string, args: JsonValue, evidence?: ToolContext["evidence"], now: Date = new Date()): string {
    const tool = this.tools.get(name);
    if (!tool) return "";
    let read: unknown = args;
    if (tool.kind === "compute" && evidence && holdsReference(args)) {
      const resolved = resolveReferences(args, evidence, evidence);
      if (resolved.ok) read = resolved.value;
    }
    const parsed = tool.input.safeParse(read);
    return parsed.success ? labelText(tool, read, parsed.data, undefined, now) : "";
  }

  /** Whether every call can run at the same time as others. */
  parallelSafe(calls: readonly ToolCall[]): boolean {
    return calls.every((call) => this.tools.get(call.name)?.parallelSafe === true);
  }

  /**
   * 跑一次调用。`allowed` 是模型这次被授权的工具集合，不在里面的直接拒。
   *
   * 绝不抛异常：所有失败都变成模型能读的 CallOutcome。
   * 被取消的调用立即返回，哪怕工具自己还没停下——调用方不该被一个不听话的工具拖住。
   */
  async execute(
    call: ToolCall,
    allowed: ReadonlySet<string>,
    context: ToolContext,
    budget: number = CALLS.resultChars,
  ): Promise<CallOutcome> {
    const fail = (text: string, failure: CallFailure, source?: string, code?: string) =>
      failed(text, failure, source, budget, code);
    const tool = allowed.has(call.name) ? this.tools.get(call.name) : undefined;
    if (!tool) {
      // 把可选列表一起给出去。模型编错名字很常见，光说「没有」它会瞎猜第二轮；
      // 给出清单，它下一步就能改对。
      return fail(
        `There is no tool named ${call.name}. Use one of: ${[...allowed].join(", ")}.`,
        "unknown_tool",
      );
    }
    let args: unknown = call.args;
    // 模型偶尔把整份参数 JSON 序列化成字符串再传出；能解析成对象就归一化，
    // 避免把明显可用的调用拒在 schema 之外（事件里仍忠实记录原始 args）。
    if (typeof args === "string") {
      try {
        const normalized: unknown = JSON.parse(args);
        if (typeof normalized === "object" && normalized !== null && !Array.isArray(normalized)) {
          args = normalized;
        }
      } catch {
        // 不是 JSON 就保持原值，交给下面的 schema 给出明确错误
      }
    }
    // 只有计算类工具需要解析引用：数据工具的标的是代码（QQQ），不可能是 {"ref":"e7"}。
    // 先做一次快速检查（holdsReference），没有引用就跳过整段，省掉解析开销。
    let inputs: string[] = [];
    if (tool.kind === "compute" && holdsReference(args)) {
      const resolved = context.evidence
        ? resolveReferences(args, context.evidence, context.evidence)
        : { ok: false as const, error: "references to earlier results are not available here" };
      if (!resolved.ok) {
        return fail(
          `The arguments do not fit ${call.name}: ${resolved.error}${hintSuffix(tool)}`,
          "invalid_arguments",
        );
      }
      args = resolved.value;
      inputs = resolved.inputs;
    }
    // 用 safeParse 而不是 parse：参数不对是常见情况，要读它的错误信息，不要它中断流程。
    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      return fail(
        `The arguments do not fit ${call.name}: ${z.prettifyError(parsed.error)}${hintSuffix(tool)}`,
        "invalid_arguments",
      );
    }
    // 还没开始就已经取消：连跑都不跑，直接答「已取消」。
    if (context.signal.aborted) return fail(message("call.cancelled"), "cancelled");
    // 造一个「永不自行完成」的 Promise，只在取消时被 resolve。
    // 它和 tool.run 一起放进 race，谁先到算谁——这样取消能立刻返回，
    // 不必等网络请求自己超时（可能 30 秒）。
    // 代价：被丢下的 tool.run 仍在后台跑。要真正终止它，得让它自己响应 signal。
    let stop = () => {};
    const cancelled = new Promise<"cancelled">((resolve) => {
      stop = () => resolve("cancelled");
      if (context.signal.aborted) stop();
      context.signal.addEventListener("abort", stop, { once: true });
    });
    try {
      const answer = await Promise.race([
        tool.run(parsed.data, { ...context, call: call.callId }),
        cancelled,
      ]);
      if (answer === "cancelled") return fail(message("call.cancelled"), "cancelled");
      // 两种返回形状要分开处理：
      // - 带 text：control 工具的「一句现成的话」，不记录、不加头、不带 provenance。
      // - 其余：结构化答案，走 recorded() 校验 + 记录 + 渲染。
      if ("text" in answer) {
        // 只有 control 型允许返回纯文本。别的工具这么返回说明写法错了，
        // 直接报错比默默接受好——否则那些结果永远不会被记录成 evidence。
        if (tool.kind !== "control") {
          return fail(
            message("call.failed", {
              tool: call.name,
              reason: "its reply in words did not fit its contract: only a control tool replies in words",
            }),
            "failed",
          );
        }
        return {
          ...bounded(answer.text, budget),
          summary: summarize(answer.summary ?? answer.text),
          ...(answer.ends ? { ends: answer.ends } : {}),
        };
      }
      return this.recorded(call, tool, answer, { args, input: parsed.data, inputs }, context, budget);
    } catch (error) {
      // 顺序不能反：取消优先（后面的错可能正是取消引起的副作用），
      // 然后是工具主动拒绝、数据源错误，最后才是兜底。
      if (context.signal.aborted) return fail(message("call.cancelled"), "cancelled");
      if (error instanceof ToolRefusalError) return fail(error.message, "refused");
      if (error instanceof DataError) {
        return fail(dataFailure(error), `data_${error.kind}`, error.details.source, error.details.code);
      }
      return fail(
        message("call.failed", {
          tool: call.name,
          reason: errorText(error),
        }),
        "failed",
      );
    } finally {
      // 必须摘掉监听器：不摘的话每调一次工具就多一个监听器挂在同一个 signal 上，
      // 调几百次就变成内存泄漏，而且取消时会触发几百个回调。
      context.signal.removeEventListener("abort", stop);
    }
  }

  /**
   * 把工具的答案变成最终结果：校验 → 记录 → 渲染。
   *
   * ── 为什么工具自己返回的还要再校验一遍 ──
   * 因为工具是人写的，声明了 {price: number} 却可能给 undefined。
   * 这层防御的是自家代码的 bug——让它在工具边界暴露，而不是等到模型读到脏数据后
   * 算出错误的结论。花几毫秒校验，换的是「不会悄悄错」。
   *
   * ── 为什么 control 工具不记录 ──
   * 它的返回值是「已保存」「计划已显示」这类话，没有数据价值，记下来只会白占空间。
   */
  private recorded(
    call: ToolCall,
    tool: Tool,
    answer: ToolAnswer<unknown>,
    { args, input, inputs }: { args: unknown; input: unknown; inputs: string[] },
    context: ToolContext,
    budget: number,
  ): CallOutcome {
    const checked = (tool.output ?? NO_DATA).safeParse(answer.payload);
    if (!checked.success) {
      return failed(
        message("call.failed", {
          tool: call.name,
          reason: `its data did not fit its contract: ${z.prettifyError(checked.error)}`,
        }),
        "failed",
        undefined,
        budget,
      );
    }
    const payload = checked.data;
    // 标签用「工具实际读到的参数」加「返回了什么」来生成——
    // 两者都比原始参数更准：原始参数里可能是引用，返回里才有真正的标的与日期。
    const label = labelText(tool, args, input, payload, context.clock?.() ?? new Date());
    // 重新展示某个已记录结果时，按「原来那个工具」的写法写，而不是按当前工具——
    // 否则同一份数据在两次展示里长得不一样。
    const writer = answer.as ?? tool;
    const shown = (id?: string) =>
      renderResult({
        ...(id ? { id } : {}),
        tool: call.name,
        label,
        provenance: answer.provenance,
        payload,
        room: writer.whole ? Number.POSITIVE_INFINITY : Math.min(CALLS.textChars, budget),
        ...(answer.shows && !id ? { of: answer.shows } : {}),
        ...(writer.table ? { table: writer.table } : {}),
        ...(writer.render ? { render: writer.render.bind(writer) } : {}),
      });
    // 同一个渲染函数调两次：一次不带编号（used for 摘要与预览），一次带编号（给模型读）。
    // 为什么要算两遍：摘要是给人看的，不该出现 [e7]；模型读的必须带编号才能引用。
    const unrecorded = shown();
    const record =
      tool.kind === "control"
        ? undefined
        : context.evidence?.publish({
            call: call.callId,
            tool: call.name,
            args: call.args,
            label,
            payload,
            preview: unrecorded.slice(0, EVIDENCE.previewChars),
            inputs,
            provenance: answer.provenance,
          });
    const text = record ? shown(record.id) : unrecorded;
    const { source, after } = answer.provenance;
    const evidence = record?.id ?? answer.shows;
    // 人看的是「返回了什么」，不是编号：所以摘要取标题下面那一行，跳过 [e7] 那行。
    const summary = summarize(answer.summary ?? unrecorded.split("\n").slice(1).join("\n"));
    // 正文从「标题行 + 来源行 + 来源提示」之后开始——这几行是固定开销，不算进数据。
    const body = unrecorded
      .split("\n")
      .slice(2 + (answer.provenance.notes?.length ?? 0))
      .join("\n");
    const preview = previewOf(payload, {
      ...(tool.preview ? { specs: tool.preview } : {}),
      text: body,
      summary,
      year: (context.clock?.() ?? new Date()).getUTCFullYear(),
    });
    return {
      ...(writer.whole ? { output: text, chars: text.length, truncated: false } : bounded(text, budget)),
      summary,
      ...(preview ? { preview } : {}),
      source: sourceOf({ source, after }),
      ...(evidence ? { evidence } : {}),
      ...(answer.provenance.as_of ? { asOf: answer.provenance.as_of } : {}),
    };
  }
}

/** What a tool that declares no output may answer with: no data at all. */
const NO_DATA = z.never();

/** The text within `budget` characters, the note about the cut included. */
function bounded(text: string, budget: number): { output: string; chars: number; truncated: boolean } {
  if (text.length <= budget) return { output: text, chars: text.length, truncated: false };
  const note = (shown: number) => `\n[cut: ${text.length - shown} of ${text.length} characters not shown]`;
  const shown = Math.max(0, budget - note(budget).length);
  return { output: text.slice(0, shown) + note(shown), chars: text.length, truncated: true };
}

function failed(
  text: string,
  failure: CallFailure,
  source?: string,
  budget: number = CALLS.resultChars,
  code?: string,
): CallOutcome {
  const { output, chars, truncated } = bounded(text, budget);
  return {
    output,
    // 出错原因压成一行：去掉「The arguments do not fit xxx:」这种引导句，只留真正的理由。
    // 时间线一行放不下引导句，而读的人只关心后半段。
    summary: summarize(
      oneLineReason(
        failure === "invalid_arguments" ? text.replace(/^The arguments do not fit [^:]+: /, "") : text,
      ),
    ),
    chars,
    truncated,
    failure,
    ...(source ? { source } : {}),
    ...(code ? { code } : {}),
  };
}

/**
 * 把数据错误翻译成模型该理解的意思。核心原则一句话：
 * 绝不能把「服务挂了」说成「没有数据」。
 * 因为两者的应对完全不同——前者该重试或换源，后者该换个标的或换时间范围。
 */
function dataFailure(error: DataError): string {
  const { source } = error.details;
  // 多个源都失败了，各有各的原因：消息里要逐个说清，而不是笼统说「都失败了」。
  if (error.details.code === "every_source_failed")
    return message("call.everySourceFailed", { detail: error.message });
  switch (error.kind) {
    case "no_data":
      return message("call.noData", { source, detail: error.message });
    case "invalid": {
      const candidates = error.details.candidates?.map((c) => `${c.symbol} (${c.name})`).join(", ");
      return message("call.invalid", {
        source,
        detail: error.message,
        ...(candidates ? { candidates } : {}),
      });
    }
    case "unsupported":
      return message("call.unsupported", { source, detail: error.message });
    case "quota":
      return message("call.quota", {
        source,
        ...(error.details.resetsAt ? { until: error.details.resetsAt } : {}),
      });
    case "rate_limited":
      return message("call.rateLimited", { source });
    case "full":
      return message("call.storageFull", { source });
    case "rejected":
    case "not_configured":
      // 当前部署根本没有这项能力的数据源时，用它自己那句话——那句话已经写清了缺什么、怎么补。
      return error.details.code === "capability_unavailable"
        ? error.message
        : message("call.credentials", { source });
    default:
      return message("call.unreachable", { source, detail: error.message });
  }
}

/** A reason over several lines (a schema error's items and paths) as one line. */
function oneLineReason(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/^\s*[✖→]\s*/, "").trim())
    .filter(Boolean)
    .join("; ");
}

function summarize(text: string): string {
  const first = text.split("\n", 1)[0] ?? "";
  return first.length > 100 ? `${first.slice(0, 99)}…` : first;
}

/** The most characters a call's label takes. */
const LABEL_CHARS = 48;

/** Arguments that page or size a call rather than say what it is about. */
const PAGING = new Set(["after", "skip", "from_line", "limit", "periods"]);

/**
 * 模型给的这个工具真正吃的那几个参数（known 是校验之后的），按给定顺序拼起来：
 * 文字、数字以及它们的列表；分页参数不算。
 * 用校验后的值而不是原始值，是为了让标签显示工具实际理解到的东西。
 */
/**
 * 一次调用的标签：用工具名、已就位的 args、校验后的 input，以及（如果已经返回）result 拼出来。
 */
function labelText(tool: Tool, args: unknown, input: unknown, result?: unknown, now = new Date()): string {
  let text = "";
  try {
    text = tool.label ? tool.label(input, result) : given(args, input as Record<string, unknown>);
  } catch {
    text = given(args, input as Record<string, unknown>);
  }
  const line = datesAsPeopleSayThem(printable(text), now.getUTCFullYear()).replace(/\s+/g, " ").trim();
  return shortened(line, LABEL_CHARS);
}

/** An ISO date, a time after it or not ("2026-06-02", "2026-06-02T23:59:59.999Z"). */
const ISO = String.raw`\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;

/**
 * 标签里的日期按全系统统一的写法处理（与 preview.ts 一致）：
 * 写成 "Nov 23"，不是当年才补上年份；两个日期挨在一起时合成区间，如 "Nov 23 2025 to Jun 2"。
 * 统一写法的意义：时间线上一眼扫过去，格式不跳。
 */
function datesAsPeopleSayThem(text: string, year: number): string {
  return text
    .replace(
      new RegExp(`\\b(${ISO})\\s+(${ISO})(?![\\w:.])`, "g"),
      (_, from: string, to: string) => `${dateText(from, year)} to ${dateText(to, year)}`,
    )
    .replace(new RegExp(`\\b${ISO}(?![\\w:.])`, "g"), (date) => dateText(date, year));
}

function given(args: unknown, known: Record<string, unknown>): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  return (
    Object.entries(args)
      .filter(([key]) => key in known && !PAGING.has(key))
      // 用工具实际读到的值（比如代码会被转成大写），前提是它确实是文字或数字——
      // 类型对不上时保留原值，避免把对象之类的展示成一堆乱码。
      .map(([key, value]) => (typeof known[key] === typeof value ? known[key] : value))
      .flatMap((value) =>
        typeof value === "string" || typeof value === "number" || typeof value === "boolean"
          ? [String(value)]
          : Array.isArray(value)
            ? [value.filter((item) => typeof item === "string" || typeof item === "number").join(",")]
            : [],
      )
      .filter(Boolean)
      .join(" ")
  );
}
