// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 一次 agent 运行：把一个 brief 变成一份答案的循环，靠模型步与工具调用推进。
 *
 * 主 agent 和每个子 agent 用的是同一份代码，只是传入的 spec 不同。这里只发"裸事件"；
 * 引擎负责把它们包进信封、拥有会话、并汇报这次运行是怎么结束的。
 *
 * 核心设计：触顶结束的是「干活」，不是「答案」。任一上限达到后，循环停下正在做的事，
 * 再要一次不带工具的最终步，这一步有自己的输出上限和宽限时间（见 reachCap）。
 *
 * 注意 token 上限按模型自己报的用量算，所以是近似值——失败的尝试不报用量。
 */

import type {
  AssistantPart,
  Cap,
  Clock,
  Event,
  FinishReason,
  Message,
  ModelChunk,
  ModelClient,
  ModelRequest,
  Replay,
  Sampling,
  ToolCall,
  ToolOutcome,
  Usage,
} from "../contracts/index.js";
import { addUsage, type ErrorKind, message, NOTICE } from "../contracts/index.js";
import { CALLS, CONTEXT, MODEL } from "../contracts/limits.js";
import type { EvidenceScope } from "../tools/evidence-store.js";
import type { CallOutcome, ToolContext, ToolRegistry } from "../tools/index.js";
import { elideOldest, fitToWindow, type Measured, requestChars } from "./budget.js";
import { WRAP_UP } from "./prompts.js";
import { abortableSleep, underPolicy } from "./recovery.js";

/** 一次运行的四把尺子：步数、本次 token、整轮 token、墙钟时间。任一触顶就切最终模式。 */
export type Caps = {
  /** 可以调工具的模型步数；最终答案那一步不算在里面。 */
  steps: number;
  /** 本次运行的输入加输出 token，按模型报的数；不设则不限。 */
  tokens?: number;
  /** 整轮（含兄弟 agent）已花的 token，由 spentTokens 提供；不设则不限。 */
  turnTokens?: number;
  /** 整次运行的墙钟时间，到点就结束，最终答案也算在内；不设则无期限。 */
  timeMs?: number;
  /**
   * 从 timeMs 里留给最终答案的那一段：只剩这么多时停止采集。
   * 不设则取「宽限时间」与「总时间四分之一」中较小的那个。
   */
  reserveMs?: number;
};

export type AgentSpec = {
  name: string;
  system: string;
  tools: readonly string[];
  caps: Caps;
  sampling?: Sampling;
  /**
   * 被时间上限逼出来的最终答案用的采样参数：关掉思考，把剩下的时间全给正文。
   * 模型不支持「跳过思考」时留空。
   */
  hurriedSampling?: Sampling;
  maxOutputTokens?: number;
  /** 触顶后最终答案那一步最多能写多少 token。 */
  finalOutputTokens?: number;
  /** 模型的上下文窗口（token）；每次请求都会被压进这个窗口。不设则无界。 */
  contextWindow?: number;
  /** 模型单次能吃进多少，当这个数小于「窗口减去输出」时以它为准。 */
  inputLimit?: number;
};

/** 运行所需的外部依赖：模型、工具表、事件出口、取消信号，以及几个可替换的时钟。 */
type AgentDeps = {
  client: ModelClient;
  registry: ToolRegistry;
  emit: (event: Event) => void;
  signal: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** 时间上限最多给最终答案留多久；不设则 120 秒。 */
  finalGraceMs?: number;
  /** 整轮到目前为止的 token，用来对 caps.turnTokens 计数。 */
  spentTokens?: () => number;
  /** 本步的工具调用把结果记到哪、又从哪读之前的结果；不设则不记录。 */
  evidence?: (step: number, signal: AbortSignal) => EvidenceScope;
  /** 运行自己的时钟，给工具用。 */
  clock?: Clock;
  /** 每次请求都带上，让服务商能把重复的前缀交给缓存命中。 */
  cacheKey?: string;
};

/** 一次运行的结局。四种状态：正常答完、触顶收尾、被取消、失败。 */
export type AgentOutcome = {
  status: "completed" | "capped" | "cancelled" | "failed";
  /** 最后一步写出的正文。 */
  answer: string;
  usage: Usage;
  /** 这次运行的完整对话，含推理与 replay 数据，供恢复用。 */
  messages: Message[];
  cap?: Cap;
  /** 模型最后一步是怎么收的；撞墙被砍而没有 finish 时留空。 */
  finish?: FinishReason;
  error?: { kind: ErrorKind; message: string };
};

type StepError = Extract<ModelChunk, { type: "error" }>["error"];
type Step = {
  parts: AssistantPart[];
  calls: ToolCall[];
  text: string;
  finish?: FinishReason;
  usage?: Usage;
  error?: StepError;
  /** 之前被放弃的尝试花掉的用量：要计入总账，但不能拿来衡量本次请求的大小。 */
  setAside?: Usage;
};

/**
 * 一个 agent 在某个会话里的缓存键。
 *
 * 主 agent 用会话 id 本身——它的对话逐轮增长，前缀自然稳定。
 * 每个子 agent 的系统提示和工具表每次都一样、且与其他 agent 不同，所以各自一个键。
 */
export function cacheKeyOf(session: string, subAgent?: string): string {
  return subAgent ? `${session}:${subAgent}` : session;
}

/** 按 `spec` 在 `brief` 上跑一次，接在 `history`（同一对话更早的轮次，原样传入）之后。 */
export async function runAgent(
  spec: AgentSpec,
  brief: string,
  deps: AgentDeps,
  history: readonly Message[] = [],
): Promise<AgentOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? abortableSleep;
  const started = now();
  const messages: Message[] = [...history, { role: "user", text: brief }];
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let cap: Cap | undefined;
  const end = (
    status: AgentOutcome["status"],
    answer: string,
    error?: { kind: ErrorKind; message: string },
    finish?: FinishReason,
  ): AgentOutcome => ({
    status,
    answer,
    usage,
    messages,
    ...(cap ? { cap } : {}),
    ...(finish ? { finish } : {}),
    ...(error ? { error: { kind: error.kind, message: error.message } } : {}),
  });

  // 时间上限是一堵墙：只剩「留给最终答案」那一段时停止采集，答案就在那段里写完，撞墙为止。
  // 没设时间上限就没有截止。两道墙的分工见下面 reachCap 的注释。
  const { timeMs } = spec.caps;
  const reserve =
    timeMs === undefined
      ? 0
      : Math.floor(spec.caps.reserveMs ?? Math.min(deps.finalGraceMs ?? MODEL.finalGraceMs, timeMs / 4));
  const deadline = new AbortController();
  const timer =
    timeMs === undefined
      ? undefined
      : setTimeout(() => deadline.abort(), Math.max(0, timeMs - reserve - (now() - started)));
  let work = AbortSignal.any([deps.signal, deadline.signal]);
  /** 最终答案开始跑之后，真正的硬墙：和上面对「采集墙」不是同一个。 */
  let wall: AbortSignal | undefined;
  // 触顶时做三件事：记下是哪个上限、取消采集墙的定时器、换成「硬墙」计时。
  // 注意这里不停 run，只是把 work 换成更短的截止，让后面几步尽快写出答案。
  const reachCap = (reached: Cap) => {
    cap = reached;
    clearTimeout(timer);
    const toWall = timeMs === undefined ? undefined : Math.max(0, Math.floor(timeMs - (now() - started)));
    wall = toWall === undefined ? undefined : AbortSignal.timeout(toWall);
    work = wall === undefined ? deps.signal : AbortSignal.any([deps.signal, wall]);
    deps.emit({
      type: "notice",
      level: "warn",
      code: `cap_${reached}`,
      text: message("run.cap", { cap: reached }),
    });
  };
  const timedOut = () => !cap && deadline.signal.aborted && !deps.signal.aborted;
  // 模型上一次实际测出来的请求大小（用来估算下次），以及上下文超长是否已经重试过一次。
  let measured: Measured | undefined;
  let window = spec.contextWindow;
  let contextRetried = false;
  // 有些模型要求每一轮的推理都得带回去；这类模型在腾地方时不能删推理。
  const keeping = { keepReasoning: deps.client.keepsReasoning === "conversation" };
  let elisionNoted = false;
  // 触顶之后「研究」停止、「记账」不停：最终步只执行那些声明了 runsAtCap 的工具，
  // 直到有一步写出答案；最后那一步不准再调工具。finalSteps 记已经跑了几步最终步。
  let finalSteps = 0;

  try {
    for (let step = 0; ; step++) {
      if (deps.signal.aborted) return end("cancelled", "");
      const reached = cap
        ? undefined
        : capReached(
            spec.caps,
            step,
            usage.inputTokens + usage.outputTokens,
            deps.spentTokens?.() ?? 0,
            now() - started,
          );
      if (reached) reachCap(reached);

      // 一旦触顶，后面每一步都是 final 模式；最后那一步就是 lastFinal。
      const final = cap !== undefined;
      const lastFinal = final && finalSteps === MODEL.finalSteps - 1;
      if (window !== undefined) {
        const tools = deps.registry.specs(spec.tools);
        const output = outputLimit(spec, final, window) ?? MODEL.defaultOutputTokens;
        // 窗口要同时装下「请求」和「它要写的输出」；如果模型单次吃进的量更小，以它为准。
        const bound = spec.inputLimit !== undefined ? Math.min(window, spec.inputLimit + output) : window;
        const elided = fitToWindow(bound, spec.system, messages, tools, output, measured, keeping);
        if (elided === undefined) {
          return end("failed", "", {
            kind: "context",
            message: message("run.tooMuchContext"),
          });
        }
        if (elided && !elisionNoted) {
          elisionNoted = true;
          deps.emit({
            type: "notice",
            level: "info",
            code: NOTICE.contextElided,
            text: message("run.olderResultsSetAside"),
          });
        }
      }
      // 收尾指令（WRAP_UP）只加在这一次请求上，存进对话的历史里不带它——
      // 否则下一轮模型会以为自己又被要求收尾。
      const request = final ? [...messages, { role: "user" as const, text: WRAP_UP }] : messages;
      const chars = requestChars(spec.system, request, deps.registry.specs(spec.tools));
      const limit = outputLimit(spec, final, window);
      // 被时间逼出来的最终答案，在模型允许的前提下关掉思考，把时间留给正文。
      const hurried = final && cap === "time" ? spec.hurriedSampling : undefined;
      const stepSpec = hurried ? { ...spec, sampling: hurried } : spec;
      const toolChoice = final ? (lastFinal ? "none" : "auto") : undefined;
      const result = await streamStep(stepSpec, request, toolChoice, limit, work, deps, sleep, {
        compact: window !== undefined,
        compacted: contextRetried,
        // 「输出翻倍」也有上限：不超过最终答案自己的上限（模型自己的），也不超过窗口的四分之一。
        ceiling: Math.min(
          spec.finalOutputTokens ?? MODEL.finalOutputTokens,
          window === undefined ? Number.POSITIVE_INFINITY : Math.floor(window / 4),
        ),
      });
      const stepUsage = { inputTokens: 0, outputTokens: 0 };
      addUsage(stepUsage, result.setAside);
      addUsage(stepUsage, result.usage);
      addUsage(usage, stepUsage);
      if (result.usage?.inputTokens) measured = { inputTokens: result.usage.inputTokens, chars };
      if (result.error) {
        if (deps.signal.aborted) return end("cancelled", "");
        // 估算值比服务商实际数出来的小：腾掉一条最老的结果、把窗口下调再试，只试一次。
        // 如果已经没有可腾的东西了，同一个请求再发还会失败，所以不再重试。
        if (result.compact && window !== undefined) {
          contextRetried = true;
          if (elideOldest(messages, keeping) > 0) {
            window = Math.floor(window * CONTEXT.retryWindowShare);
            measured = undefined;
            step--;
            continue;
          }
        }
        if (timedOut()) {
          reachCap("time");
          continue;
        }
        if (final && result.error.kind === "aborted" && wall?.aborted) {
          // 答案撞到硬墙：就到这里，写出多少给多少。
          // 如果一个字都没写，要明确告诉用户「时限太短」，不能沉默。
          deps.emit(
            result.text.trim()
              ? {
                  type: "notice",
                  level: "warn",
                  code: NOTICE.answerCut,
                  text: message("run.answerCutAtLimit"),
                }
              : {
                  type: "notice",
                  level: "warn",
                  code: NOTICE.answerEmpty,
                  // 不能要求跳过思考的模型，换个说法：等它有能力时再来得及。
                  text: message(spec.hurriedSampling ? "run.timeTooShort" : "run.timeTooShortThinking"),
                },
          );
          if (result.text) messages.push({ role: "assistant", parts: [{ type: "text", text: result.text }] });
          return end("capped", answerOf(messages.slice(history.length), deps.registry));
        }
        // 不是用户取消、也不是撞墙，而是别的东西把它掐断了：算失败，不算取消。
        if (final && result.error.kind === "aborted") {
          return end("failed", "", { kind: "provider", message: message("run.stepError") });
        }
        if (result.error.kind === "aborted") return end("cancelled", "");
        return end("failed", "", result.error);
      }
      // 只要一步跑完了，就一定要记账（哪怕它是以 content-filter 或 error 收的），
      // 否则用量会漏算。
      deps.emit({
        type: "model.step.completed",
        finish: result.finish ?? "other",
        usage: result.usage ?? { inputTokens: 0, outputTokens: 0 },
        ...(result.setAside ? { setAside: result.setAside } : {}),
      });
      if (result.finish === "content-filter") {
        return end("failed", "", { kind: "content_filter", message: message("run.declined") });
      }
      if (result.finish === "error") {
        return end("failed", "", { kind: "provider", message: message("run.stepError") });
      }

      if (final) finalSteps++;
      if (result.calls.length === 0 || lastFinal) {
        // 最后那步不准调工具；它硬生成的 tool-call 没有执行，所以也不写回对话。
        messages.push({
          role: "assistant",
          parts: result.parts.filter((part) => part.type !== "tool-call"),
        });
        if (result.finish === "length") {
          deps.emit({
            type: "notice",
            level: "warn",
            code: NOTICE.answerCut,
            text: message("run.answerCut"),
          });
        }
        const answer = answerOf(messages.slice(history.length), deps.registry);
        if (final && !answer) {
          deps.emit({
            type: "notice",
            level: "warn",
            code: NOTICE.answerEmpty,
            text: message("run.noAnswerAtLimit"),
          });
        }
        return end(final ? "capped" : "completed", answer, undefined, result.finish ?? "other");
      }

      messages.push({
        role: "assistant",
        parts: result.parts,
      });
      const { results, ends } = await runCalls(result.calls, new Set(spec.tools), work, deps, step, final);
      messages.push({ role: "tool", results });
      if (deps.signal.aborted) return end("cancelled", "");
      // 某个调用把话语权交回给人（比如 ask_user）：用它自己的收尾语结束整次运行。
      if (ends.length) {
        messages.push({ role: "assistant", parts: [{ type: "text", text: ends.join("\n\n") }] });
        return end("completed", answerOf(messages.slice(history.length), deps.registry), undefined, "stop");
      }
      if (timedOut()) reachCap("time");
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从对话里取出「这次运行的答案」。
 *
 * 定义很关键：答案是「最后一次工具调用之后写的正文」，不是最后一条消息——
 * 和工具调用同时出现的那段文字算进度汇报，不算答案。
 *
 * 有个例外：如果最后一次是记账类调用（比如记录决策）而后面没写正文，
 * 就退回到最后一次「研究类」调用（数据、计算、agent）之后写的内容，按顺序拼起来。
 * 这样即使模型把报告写在记账调用前面，答案也不会丢。
 */
function answerOf(messages: readonly Message[], registry: Pick<ToolRegistry, "kindOf">): string {
  const calls = (research: boolean) => (message: Message) =>
    message.role === "assistant" &&
    message.parts.some(
      (part) => part.type === "tool-call" && (!research || registry.kindOf(part.name) !== "control"),
    );
  const textAfter = (index: number) =>
    messages
      .slice(index + 1)
      .flatMap((message) => (message.role === "assistant" ? message.parts : []))
      .flatMap((part) => (part.type === "text" && part.text.trim() ? [part.text.trim()] : []))
      .join("\n\n");
  return textAfter(messages.findLastIndex(calls(false))) || textAfter(messages.findLastIndex(calls(true)));
}

/**
 * 一步最多能写多少 token：取 spec 的上限；如果是最终步，再压到最终答案自己的上限；
 * 有窗口时，一律不超过窗口的四分之一（余下四分之三留给对话本身）。
 */
function outputLimit(spec: AgentSpec, final: boolean, window: number | undefined): number | undefined {
  const finalTokens = spec.finalOutputTokens ?? MODEL.finalOutputTokens;
  let limit = final ? Math.min(spec.maxOutputTokens ?? finalTokens, finalTokens) : spec.maxOutputTokens;
  // 一步最多写窗口的四分之一，剩下的留给对话，避免输出把上下文撑爆。
  if (window !== undefined) limit = Math.min(limit ?? MODEL.defaultOutputTokens, Math.floor(window / 4));
  return limit;
}

function capReached(
  caps: Caps,
  step: number,
  runTokens: number,
  turnTokens: number,
  elapsedMs: number,
): Cap | undefined {
  if (step >= caps.steps) return "steps";
  if (caps.tokens !== undefined && runTokens >= caps.tokens) return "tokens";
  if (caps.turnTokens !== undefined && turnTokens >= caps.turnTokens) return "tokens";
  if (caps.timeMs !== undefined && elapsedMs >= caps.timeMs) return "time";
  return undefined;
}

/**
 * 一步模型调用，外面套一层「失败恢复策略」（underPolicy）。
 *
 * 具体会发生的三件事：
 * 1. 失败但可能自己好的（网络抖、流被掐断）：等一会儿重试；中途写出的内容会被放弃并记账。
 * 2. 回来是空白：再要一次，并且把输出上限翻倍（但不超过 ceiling）——
 *    因为常见原因是思考把额度吃光了。
 * 3. 上下文装不下：不在这里处理，带 compact 标记交回调用方去腾地方。
 *
 * 被放弃的尝试花掉的 token 都算进这一步的用量，不会凭空消失。
 */
async function streamStep(
  spec: AgentSpec,
  messages: Message[],
  toolChoice: ModelRequest["toolChoice"],
  maxOutputTokens: number | undefined,
  signal: AbortSignal,
  deps: AgentDeps,
  sleep: NonNullable<AgentDeps["sleep"]>,
  allowed: { compact: boolean; compacted: boolean; ceiling: number | undefined },
): Promise<Step & { compact?: true }> {
  const { last, setAside, compact, cancelled } = await underPolicy(
    (limit) => streamOnce(spec, messages, toolChoice, limit, signal, deps),
    (step) => ({ ...step, calls: step.calls.length }),
    {
      compact: allowed.compact,
      compacted: allowed.compacted,
      ...(maxOutputTokens !== undefined ? { outputTokens: maxOutputTokens } : {}),
      ...(allowed.ceiling !== undefined ? { outputCeiling: allowed.ceiling } : {}),
    },
    signal,
    sleep,
    (step, retry) =>
      deps.emit({
        type: "notice",
        level: "warn",
        code: NOTICE.modelRetry,
        text: message("run.retrying", { reason: step.error?.message ?? "" }),
        retry,
      }),
  );
  return {
    ...last,
    ...(setAside ? { setAside } : {}),
    ...(compact ? { compact } : {}),
    ...(cancelled ? { error: { kind: "aborted", message: "cancelled", retryable: false } } : {}),
  };
}

async function streamOnce(
  spec: AgentSpec,
  messages: Message[],
  toolChoice: ModelRequest["toolChoice"],
  maxOutputTokens: number | undefined,
  signal: AbortSignal,
  deps: AgentDeps,
): Promise<Step> {
  const step: Step = { parts: [], calls: [], text: "" };
  const request = {
    system: spec.system,
    messages,
    // 最终步仍然把工具声明发出去，只是用 toolChoice 禁掉调用。
    // 为什么不能直接去掉工具：请求前缀一变，服务商的 prompt 缓存会全部失效。
    tools: deps.registry.specs(spec.tools),
    ...(toolChoice ? { toolChoice } : {}),
    ...(spec.sampling ? { sampling: spec.sampling } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(deps.cacheKey ? { cacheKey: deps.cacheKey } : {}),
  };
  // 流式输出是按块（block）来的：一个块后面可能还有尾巴（比如结尾的签名），
  // 即使中间插进了别的块，尾巴也要接回自己那一块，不能并到当前正在写的那块上。
  type Written = Extract<AssistantPart, { type: "text" | "reasoning" }>;
  let open: Written | undefined;
  const blocks = new Map<string, Written>();
  for await (const chunk of deps.client.stream(request, signal)) {
    switch (chunk.type) {
      case "text":
      case "reasoning": {
        const key = chunk.block === undefined ? undefined : `${chunk.type} ${chunk.block}`;
        const found = key === undefined ? open : blocks.get(key);
        // 不带 block 编号的块，属于当前正在写的那个分段（类型对得上才算）。
        let part: Written;
        if (found && found.type === chunk.type) part = found;
        else {
          part = { type: chunk.type, text: "" };
          step.parts.push(part);
          if (key !== undefined) blocks.set(key, part);
        }
        open = part;
        part.text += chunk.text;
        if (chunk.replay) part.replay = mergeReplay(part.replay, chunk.replay);
        if (chunk.type === "text") step.text += chunk.text;
        if (chunk.text) {
          deps.emit(
            chunk.type === "text"
              ? { type: "model.text.delta", text: chunk.text }
              : { type: "model.reasoning.delta", text: chunk.text },
          );
        }
        break;
      }
      case "tool-call": {
        open = undefined;
        const { type: _, ...call } = chunk;
        step.calls.push(call);
        step.parts.push(chunk);
        break;
      }
      case "finish":
        step.finish = chunk.reason;
        step.usage = chunk.usage;
        break;
      case "error":
        step.error = chunk.error;
        break;
    }
  }
  return step;
}

/**
 * 执行一步里的所有调用，结果按「原来的顺序」返回。
 *
 * 并发规则：连续多个 parallelSafe 的调用成一组并行（每组最多 CALLS.atOnce 个）；
 * 中间夹了不能并行的调用，就在它前后切开，串行执行。
 *
 * 两类调用不执行、直接回一句话：超过单步调用数上限的；触顶之后那些没有声明 runsAtCap 的。
 */
async function runCalls(
  calls: ToolCall[],
  allowed: ReadonlySet<string>,
  signal: AbortSignal,
  deps: AgentDeps,
  step: number,
  capped: boolean,
): Promise<{ results: ToolOutcome[]; ends: string[] }> {
  const evidence = deps.evidence?.(step, signal);
  const context: ToolContext = {
    signal,
    ...(evidence ? { evidence } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
  };
  for (const call of calls) {
    const kind = deps.registry.kindOf(call.name);
    deps.emit({
      type: "tool.called",
      call: call.callId,
      name: call.name,
      args: call.args,
      label: deps.registry.label(call.name, call.args, evidence, deps.clock?.() ?? new Date()),
      ...(kind ? { kind } : {}),
    });
  }
  // 那些会结束整次运行的调用（如 ask_user）留下来的收尾语，按调用下标存放。
  const ends: (string | undefined)[] = new Array(calls.length);
  const runOne = async (call: ToolCall, index: number): Promise<ToolOutcome> => {
    const notRun = (output: string, summary: string): CallOutcome => ({
      output,
      summary,
      chars: 0,
      truncated: false,
      failure: "failed",
    });
    const outcome =
      index >= CALLS.perStep
        ? notRun(
            `Not run: one step may call at most ${CALLS.perStep} tools. Ask again for what you still need.`,
            message("tool.notRun"),
          )
        : capped && !deps.registry.runsAtCap(call.name)
          ? notRun("Not run: the limit for this question was reached.", message("tool.notRunAtLimit"))
          : await deps.registry.execute(call, allowed, context);
    deps.emit(
      outcome.failure
        ? {
            type: "tool.failed",
            call: call.callId,
            error: {
              kind: outcome.failure,
              message: outcome.summary,
              ...(outcome.code ? { code: outcome.code } : {}),
            },
          }
        : {
            type: "tool.completed",
            call: call.callId,
            summary: outcome.truncated ? `${outcome.summary} (cut)` : outcome.summary,
            chars: outcome.chars,
            ...(outcome.source ? { source: outcome.source } : {}),
            ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
            ...(outcome.asOf ? { asOf: outcome.asOf } : {}),
            ...(outcome.preview ? { preview: outcome.preview } : {}),
          },
    );
    if (outcome.ends && !outcome.failure) ends[index] = outcome.ends;
    return {
      callId: call.callId,
      name: call.name,
      output: outcome.output,
      ...(outcome.failure ? { isError: true } : {}),
      ...(outcome.evidence ? { evidence: outcome.evidence } : {}),
    };
  };
  // 按原顺序推进：必须单独跑的调用就单独跑；夹在它前后的、可并行的调用各自成组并行。
  // 结果仍然写回 outcomes 的原下标，所以顺序不乱。
  const outcomes: ToolOutcome[] = new Array(calls.length);
  for (let start = 0; start < calls.length; ) {
    let end = start + 1;
    if (deps.registry.parallelSafe([calls[start] as ToolCall])) {
      while (end < calls.length && deps.registry.parallelSafe([calls[end] as ToolCall])) end++;
    }
    let next = start;
    const worker = async () => {
      while (next < end) {
        const index = next++;
        outcomes[index] = await runOne(calls[index] as ToolCall, index);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CALLS.atOnce, end - start) }, worker));
    start = end;
  }
  return { results: outcomes, ends: ends.filter((text) => text !== undefined) };
}

/** 一个块的 replay 数据分几次到达时合并：按服务商分开，后到的字段覆盖先到的。 */
function mergeReplay(earlier: Replay | undefined, later: Replay): Replay {
  const merged: Replay = { ...earlier };
  for (const [provider, data] of Object.entries(later)) merged[provider] = { ...merged[provider], ...data };
  return merged;
}
