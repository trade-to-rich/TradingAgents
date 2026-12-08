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

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  constructor(tools: Tool[] = []) {
    for (const tool of tools) this.add(tool);
  }

  add(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`tool ${tool.name} is registered twice`);
    // Tool arguments are a JSON object; refuse anything else here rather than at the first call.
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
   * A call's arguments in a few words for people, at most `LABEL_CHARS` long: the tool's own label when
   * it has one, else the values the model gave for what the tool takes, paging left out. References are
   * read from `evidence` first, so a label names the results they point to (NVDA), never their ids. Nothing
   * for an unknown tool or arguments that do not fit it (a value it does not take is never shown). Never throws.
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
    // 只有计算类工具需要解析引用：数据工具的标的是代码（QQQ），不可能是 {"ref":"e7"}。
    // 先做一次快速检查（holdsReference），没有引用就跳过整段，省掉解析开销。
    let args: unknown = call.args;
    let inputs: string[] = [];
    if (tool.kind === "compute" && holdsReference(args)) {
      const resolved = context.evidence
        ? resolveReferences(args, context.evidence, context.evidence)
        : { ok: false as const, error: "references to earlier results are not available here" };
      if (!resolved.ok) {
        return fail(`The arguments do not fit ${call.name}: ${resolved.error}`, "invalid_arguments");
      }
      args = resolved.value;
      inputs = resolved.inputs;
    }
    // 用 safeParse 而不是 parse：参数不对是常见情况，要读它的错误信息，不要它中断流程。
    const parsed = tool.input.safeParse(args);
    if (!parsed.success) {
      return fail(
        `The arguments do not fit ${call.name}: ${z.prettifyError(parsed.error)}`,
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
    // Named from the arguments as the tool read them and from what came back.
    const label = labelText(tool, args, input, payload, context.clock?.() ?? new Date());
    // A record shown whole again is written as its own tool writes it.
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
    // The person watching reads what came back, not the id: the line after the header.
    const summary = summarize(answer.summary ?? unrecorded.split("\n").slice(1).join("\n"));
    // Below the head (its line, the source's, the provenance notes): what the model reads of the data.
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
    // What went wrong, on one line: the reason the model read, without the sentence that introduces it.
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

/** What the model should understand from a data failure: never an outage passed off as "no data". */
function dataFailure(error: DataError): string {
  const { source } = error.details;
  // Several sources failed, each for its own reason: the message says each one.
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
      // A capability no source in this setup offers says so in its own words.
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
 * The values the model gave for what the tool takes (`known`, the validated arguments), joined in the
 * order given, as the tool reads them: words and numbers, and lists of them; paging left out.
 */
/**
 * The label of a call of `tool` with `args` (references put in place) read as `input`, and its `result`
 * once it has answered.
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
 * A label's dates as the transcript writes them everywhere (preview.ts): "Nov 23", with the year when it is not
 * `year`'s; two side by side (a call's start and end) as a range, "Nov 23 2025 to Jun 2".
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
      // As the tool reads it (a ticker upper-cased), when it reads it as words or numbers.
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
