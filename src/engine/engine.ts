// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 引擎：一个会话，承载多轮问答。
 *
 * 每来一个问题，它跑一次主 agent，并把这次运行发出的所有「裸事件」包装成带信封的事件
 * （补上 seq、ts、session、turn、run、parent），按顺序推给客户端。
 *
 * ── 两条消费路径，为什么同时存在 ──
 * 1. 事件流（events）：界面用。模型边写边显示，用户能看见进展。
 * 2. 结果（outcome）：脚本用。只关心最后答案，不关心中间过程，等它就行。
 * 同一个轮次同时提供两者，是因为一段逻辑既能被真人看着跑，也能被程序批量跑，
 * 不必写两份实现。
 *
 * ── 「每轮恰好一个终止事件」是硬约束 ──
 * 界面靠终止事件来决定什么时候停止转圈。少一个就永远卡在运行中，
 * 多一个就会出现两次结尾。所以下面每个返回点都严格对应一个终止事件。
 */

import { v7 } from "uuid";
import type { AgentFile } from "../agents/agent-file.js";
import { requestChars } from "../agents/budget.js";
import { type AgentOutcome, type AgentSpec, cacheKeyOf, runAgent } from "../agents/index.js";
import { ASKING, modeGuidance, NO_ONE_TO_ASK } from "../agents/prompts.js";
import {
  APP_NAME,
  addUsage,
  EVENT_SCHEMA_VERSION,
  type Event,
  type EventEnvelope,
  errorText,
  type Message,
  type Mode,
  type ModelClient,
  message,
  NOTICE,
  type Replay,
  type RouteName,
  type Sampling,
  type ToolSpec,
  type Usage,
} from "../contracts/index.js";
import { CALLS, CONTEXT, DEFAULT_LIMITS, type Limits, questionReserve } from "../contracts/limits.js";
import { citationsOf, type EvidenceRecord, EvidenceStore } from "../tools/evidence-store.js";
import { type Tool, ToolRegistry } from "../tools/index.js";
import { calendarContext } from "./calendar.js";
import { compact, compactionPlan, turnsOf } from "./compaction.js";
import { type RunRecord, type Skill, TurnRuntime } from "./delegation.js";
import type { Memory } from "./memory.js";

export type EngineOptions = {
  client: ModelClient;
  /** The model's route as a session remembers it. */
  route?: RouteName;
  /** Whether a call for data no source here serves brings the one-time sign-up nudge (true unless set). */
  signUpNudge?: boolean;
  registry: ToolRegistry;
  main: AgentSpec;
  /** The client's version, reported when the session starts. */
  version: string;
  session?: string;
  now?: () => Date;
  /** Sub-agents the main agent may call, and skills it may load (none unless given). */
  agents?: readonly AgentFile[];
  skills?: readonly Skill[];
  /** Where an earlier run of this session left off, when it is resumed. */
  restore?: RestoredState;
  /** Sampling for writing a summary of earlier turns (no thinking needed). */
  summarySampling?: Sampling;
  /** Notes, decisions and lessons kept across sessions; none unless given. */
  memory?: Memory;
  /** What a question and its agents may use; the defaults (step guards only) unless given. */
  limits?: Limits;
  /** Tools every agent has besides its data tools (compute, the evidence tool); none unless given. */
  core?: readonly Tool[];
  /** The session's recorded results; a store of this engine's own, kept in memory, unless given. */
  evidence?: EvidenceStore;
  /** Whether a person is there to answer the main agent's questions (the terminal UI); not unless set. */
  asks?: boolean;
};

/** What a resumed session continues from: its conversation and its counters. */
export type RestoredState = {
  history: Message[];
  /** The next envelope's sequence number, and the number of turns asked so far. */
  seq: number;
  turns: number;
  /** The history's size in tokens as the model last counted it, when known. */
  historyTokens?: number;
  /** Whether the session has already shown the sign-up nudge. */
  nudged?: boolean;
  /**
   * Whether the session has already started in this run, as when its engine is replaced between turns:
   * it is not said again to have started or resumed.
   */
  started?: boolean;
};

/**
 * 这一轮对「下一轮起点」的改动。三个字段各管一件事：
 * - replaced：历史被压缩替换成了什么（没压缩就没有）。
 * - added：这一轮新加进去的消息（失败或取消的轮次为空——半截对话不继续用）。
 * - tokens：这一轮之后历史的 token 数，供下一轮判断要不要压缩。
 *
 * 为什么要把「替换」和「新增」分开：会话文件是 append-only 的，
 * 落盘时需要知道哪些是「覆盖前面的」、哪些是「接在后面的」，写法和恢复方式都不一样。
 */
type HistoryChange = {
  replaced?: Message[];
  added: Message[];
  /** The size of the history after the turn, as the model counted it on the turn's last step. */
  tokens?: number;
};

/**
 * 一轮的结局。除了状态和答案，还带几样东西供上层使用：
 * - messages / runs：主 agent 与各子 agent 的完整对话，供审阅和落盘。
 * - usage：包含所有 run，不只是主 agent 的。
 * - evidence：这一轮记录下来的所有结果，按顺序。
 */
export type TurnOutcome = Pick<AgentOutcome, "status" | "answer" | "usage" | "cap" | "error" | "messages"> & {
  runs: RunRecord[];
  history: HistoryChange;
  /** The results the turn's runs recorded, in order. */
  evidence: EvidenceRecord[];
  /** Time from the question to the end of its turn. */
  durationMs: number;
};

export type Turn = {
  /** The turn's id within its session ("t1", "t2", ...). */
  id: string;
  /** The turn's events; leaving the loop early cancels the turn. */
  events: AsyncIterable<EventEnvelope>;
  outcome: Promise<TurnOutcome>;
  cancel(): void;
};

/** mode 表示用户希望怎么处理这个问题（默认 auto，即让模型自己决定要不要先给计划）。 */
export type AskOptions = { signal?: AbortSignal; mode?: Mode };

export class Engine {
  readonly session: string;
  /** 事件信封的全局序号，跨轮单调递增，客户端靠它发现丢包。 */
  private seq = 0;
  /** 已经问过几个问题，用来生成 t1、t2 这样的轮次 id。 */
  private turns = 0;
  /** 是否已经发过 session.started。引擎可能在一轮之间被替换，替换后不该再说「会话开始了」。 */
  private started = false;
  /** 引导注册的提示一条会话只出现一次。 */
  private nudged = false;
  /**
   * 是否有一轮正在跑。
   *
   * 为什么必须有这个锁：同一个引擎不允许两个问题同时跑——history 是共享的，
   * 两轮交错写会把对话顺序搞乱，而且 UI 也只有一条时间线。
   * 并发需求靠上层开多个引擎实例解决。
   */
  private busy = false;
  /** 对话历史。每一轮的起点，也是压缩的对象。 */
  private history: Message[] = [];
  /**
   * 模型上次数出来的历史大小（token）。被裁剪或替换后变回未知（undefined），
   * 因为那之后的大小已经和模型数过的不一样了，继续用旧数会低估。
   */
  private historyTokens: number | undefined;

  private readonly evidence: EvidenceStore;

  /** The names of the agents and skills this engine offers the main agent. */
  offered(): { agents: string[]; skills: string[] } {
    return {
      agents: (this.options.agents ?? []).map((spec) => spec.name),
      skills: (this.options.skills ?? []).map((skill) => skill.name),
    };
  }

  constructor(private readonly options: EngineOptions) {
    this.session = options.session ?? newSessionId();
    this.evidence = options.evidence ?? new EvidenceStore();
    const restore = options.restore;
    if (restore) {
      this.history = restore.history;
      this.historyTokens = restore.historyTokens;
      this.seq = restore.seq;
      this.turns = restore.turns;
      this.nudged = restore.nudged ?? false;
      this.started = restore.started ?? false;
    }
  }

  /** Where the session stands between turns, for an engine that takes over from this one. */
  state(): RestoredState {
    if (this.busy) throw new Error(message("run.busy"));
    return {
      history: this.history,
      seq: this.seq,
      turns: this.turns,
      ...(this.historyTokens !== undefined ? { historyTokens: this.historyTokens } : {}),
      nudged: this.nudged,
      started: this.started,
    };
  }

  /** The model the session's turns run on. */
  get model(): string {
    return this.options.client.model;
  }

  /** The model's route as a session remembers it, when known. */
  get route(): RouteName | undefined {
    return this.options.route;
  }

  /** Who the replay data this engine's model attaches may be sent back to, if anyone after the turn. */
  get replayKey(): string | undefined {
    return this.options.client.replayKey;
  }

  ask(question: string, { signal, mode = "auto" }: AskOptions = {}): Turn {
    if (this.busy) throw new Error(message("run.busy"));
    this.busy = true;
    const turn = `t${++this.turns}`;
    const run = `${turn}.main`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();

    const queue = new EventQueue(abort);
    const { client, registry, main } = this.options;
    const envelope = (event: Event, run?: string, parent?: string): EventEnvelope => ({
      v: EVENT_SCHEMA_VERSION,
      seq: this.seq++,
      ts: (this.options.now?.() ?? new Date()).toISOString(),
      session: this.session,
      turn,
      ...(run ? { run } : {}),
      ...(parent ? { parent } : {}),
      event,
    });
    const emitTurn = (event: Event) => queue.push(envelope(event));
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    // The question's limits run from here: its time (compaction and notes included) and the turn's tokens.
    const limits = this.options.limits ?? DEFAULT_LIMITS;
    const askedAt = Date.now();
    // The turn's length on a clock that a changed system time cannot move.
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const questionEnds = limits.question.timeMs === undefined ? undefined : askedAt + limits.question.timeMs;
    // Adds one model call's usage to the turn's.
    const count = (step: Usage) => addUsage(usage, step);
    // Every run of the turn, the main agent's and its sub-agents', emits here; usage is the turn's total.
    const emitFor = (run: string, parent: string | undefined, event: Event) => {
      queue.push(envelope(event, run, parent));
      // The first call in the session for data no source here offers brings the sign-up nudge, once.
      if (
        event.type === "tool.failed" &&
        event.error.code === NOTICE.capabilityUnavailable &&
        this.options.signUpNudge !== false &&
        !this.nudged
      ) {
        this.nudged = true;
        queue.push(
          envelope({
            type: "notice",
            level: "info",
            code: NOTICE.capabilityUnavailable,
            text: message("data.signUp", { app: APP_NAME }),
          }),
        );
      }
      if (event.type === "model.step.completed") {
        count(event.usage);
        if (event.setAside) count(event.setAside);
        queue.push(envelope({ type: "usage.updated", usage: { ...usage } }));
      }
    };
    // 用主 agent 最后一步的用量来估「历史的真实大小」。
    // 为什么不用各步累加：每一步的 input 都包含整段历史，累加会重复计算。
    // 为什么要减掉 reasoning：下一步请求不带推理，减掉才是下一轮实际要发的量。
    let lastStep: Usage | undefined;
    let reasoning = 0;
    const emitRun = (event: Event) => {
      if (event.type === "model.step.completed") {
        reasoning += event.usage.reasoningTokens ?? 0;
        if (event.usage.inputTokens) lastStep = event.usage;
      }
      emitFor(run, undefined, event);
    };
    // 主 agent 每次请求除了对话之外还要带的东西：系统提示 + 工具定义。
    // 压缩减不掉这部分，所以算历史大小时要把它剔除，否则会高估对话本身的大小。
    let overhead: { system: string; tools: ToolSpec[] } | undefined;
    // 这一轮里「不属于任何 run」的模型调用（压缩摘要、写教训）把用量报成 usage.updated。
    // 它要计入整轮花费，但不能算成主 agent 的一步——否则步数和上下文估计都会错。
    const emitAside = (event: Event) => {
      if (event.type === "usage.updated") {
        count(event.usage);
        emitTurn({ type: "usage.updated", usage: { ...usage } });
      } else emitRun(event);
    };

    if (!this.started) {
      this.started = true;
      emitTurn({
        type: "session.started",
        model: client.model,
        version: this.options.version,
      });
      if (this.options.restore) emitTurn({ type: "session.resumed", fromSeq: this.options.restore.seq });
    }
    emitTurn({ type: "turn.started", question, mode });
    emitRun({ type: "agent.started", agent: main.name, tier: "deep", model: client.model });

    // 把今天的日期（带星期）写进提示词，而不是让模型自己推算。
    // 模型算星期几很容易错，而「今天是几号」会影响「这份数据算不算最新」的判断。
    const calendar = calendarContext(this.options.now?.() ?? new Date());
    const runtime = new TurnRuntime({
      session: this.session,
      turn,
      main: run,
      client,
      data: registry.list(),
      core: this.options.core ?? [],
      evidence: this.evidence,
      agents: this.options.agents ?? [],
      skills: this.options.skills ?? [],
      calendar,
      emit: emitFor,
      limits,
      spentTokens: () => usage.inputTokens + usage.outputTokens,
      clock: this.options.now ?? (() => new Date()),
      ...(this.options.asks ? { asks: true } : {}),
      ...(questionEnds !== undefined ? { questionEnds } : {}),
      model: {
        ...(main.contextWindow ? { contextWindow: main.contextWindow } : {}),
        ...(main.inputLimit ? { inputLimit: main.inputLimit } : {}),
        ...(main.sampling ? { sampling: main.sampling } : {}),
        ...(main.hurriedSampling ? { hurriedSampling: main.hurriedSampling } : {}),
      },
    });
    const memory = this.options.memory?.turnTools({
      session: this.session,
      turn,
      emit: emitAside,
    });
    const tools = [...runtime.tools(), ...(memory?.tools ?? [])];
    const data = new Set(registry.list().map((tool) => tool.name));
    // 主 agent 的系统提示是拼起来的：基础提示 + 有没有人可问 + 专家清单 + skill 清单 + 用户笔记 + 日期 + 模式说明。
    // 顺序有讲究：前面的部分每一轮都一样，放前面能让服务商的 prompt 缓存命中；
    // 会变的东西（用户笔记、日期）放后面，缓存失效的代价最小。
    const specWith = (notes: string) => ({
      ...main,
      system: [
        main.system,
        this.options.asks ? ASKING : NO_ONE_TO_ASK,
        runtime.agentList(),
        runtime.skillList(),
        notes,
        calendar,
        modeGuidance(mode),
      ]
        .filter(Boolean)
        .join("\n\n"),
      tools: [...main.tools, ...tools.map((tool) => tool.name).filter((name) => !data.has(name))],
    });
    // before 记下「本轮开始前历史有多长」，用于事后切出本轮新增的部分。
    let before = this.history.length;
    // 压缩是有损的（老轮次变成纪要）。如果这一轮最后失败了，这次压缩就白损了，
    // 所以先存一份原始历史，必要时回滚。这一轮成功才坐实压缩结果。
    const earlier = this.history;
    let replaced: Message[] | undefined;
    // 准备阶段（压缩 + 读笔记）也受限：必须在「整轮时间 减去 留给答案的 reserve」之前完成。
    // 否则一个坏掉的压缩可以把所有时间吃掉，答案一个字都写不出来。
    const preparing =
      questionEnds === undefined
        ? controller.signal
        : AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(Math.max(0, questionEnds - questionReserve(limits) - Date.now())),
          ]);
    const outcome = this.compactIfNeeded(question, preparing, controller.signal, emitTurn, emitAside)
      .then(async (compacted) => {
        let asked = question;
        if (compacted) {
          replaced = compacted.history;
          this.history = compacted.history;
          before = compacted.history.length;
          // With no turn kept, the summary opens this turn's question.
          if (compacted.prefix) asked = `${compacted.prefix}\n\n---\n\n${question}`;
        }
        // The user's notes, read within the question's time; without them when it runs out first.
        const notes = await untilAborted(
          this.options.memory?.notesContext().catch(() => "") ?? Promise.resolve(""),
          preparing,
          "",
        );
        // 主 agent 的预算：步数来自配置，token 与时间来自整轮的限制。
        // 时间这里传的是「还剩下多少」，不是原始值——准备阶段已经花掉了一部分。
        const mainCaps = {
          steps: limits.question.steps,
          ...(limits.question.tokens !== undefined ? { turnTokens: limits.question.tokens } : {}),
          ...(questionEnds !== undefined
            ? {
                timeMs: Math.max(0, Math.floor(questionEnds - Date.now())),
                reserveMs: questionReserve(limits),
              }
            : {}),
        };
        const mainSpec = { ...specWith(notes), caps: mainCaps };
        const mainTools = new ToolRegistry(tools);
        // 记下系统提示与工具定义的大小，事后算 historySize 时要减掉它们。
        overhead = { system: mainSpec.system, tools: mainTools.specs(mainSpec.tools) };
        return runAgent(
          mainSpec,
          asked,
          {
            client,
            registry: mainTools,
            emit: emitRun,
            signal: controller.signal,
            spentTokens: () => usage.inputTokens + usage.outputTokens,
            evidence: (step, signal) => this.evidence.scope(turn, run, step, signal),
            clock: this.options.now ?? (() => new Date()),
            cacheKey: cacheKeyOf(this.session),
          },
          this.history,
        );
      })
      .catch(
        (error: unknown): AgentOutcome => ({
          status: "failed",
          answer: "",
          usage,
          messages: [],
          error: { kind: "internal", message: errorText(error) },
        }),
      )
      .then(async (result) => {
        // 等所有子 agent 收尾（各自发出终止事件），之后才算这一轮结束。
        // 有整轮时间限制时，等待也被限制住——不能因为它卡住就多等。
        const toWall =
          questionEnds === undefined ? undefined : Math.max(0, Math.floor(questionEnds - Date.now()));
        const runs = await runtime.close(
          toWall === undefined ? undefined : Math.min(toWall, CALLS.subagentsStopMs),
        );
        // 关掉证据区：之后再有工具想往里写会失败。因为这一轮的结局正在写，
        // 迟到的结果不该再混进来，否则 evidence 列表会和事件流对不上。
        this.evidence.closeTurn(turn);
        // 模型记录的决策，只在「这一轮真的给出了答案」时才落盘。
        // 为什么：决策是拿来事后结算的。一轮失败了却留下一条决策，
        // 之后会被当成有效判断去统计，污染校准数据。没有答案就不算决策。
        if (memory && (result.status === "completed" || result.status === "capped") && result.answer.trim()) {
          const left =
            questionEnds === undefined ? undefined : Math.max(0, Math.floor(questionEnds - Date.now()));
          await memory
            .commit(left === undefined ? undefined : AbortSignal.timeout(left))
            .catch((error: unknown) =>
              emitRun({
                type: "notice",
                level: "warn",
                code: NOTICE.memoryFailed,
                text: message("run.decisionNotSaved", {
                  reason: errorText(error),
                }),
              }),
            );
        }
        // 把答案里的 [e7] 编号整理成人能读的来源清单。
        // 没有对应记录的编号单独拎出来（missingCitations）——
        // 这等于在告诉用户「模型引用了不存在的东西」，是可信度问题，不能悄悄丢掉。
        const cited = (answer: string) => {
          const { sources, missing } = citationsOf(answer, (id) => this.evidence.get(id));
          return {
            ...(sources.length ? { sources } : {}),
            ...(missing.length ? { missingCitations: missing } : {}),
          };
        };
        switch (result.status) {
          case "completed":
            emitRun({ type: "agent.completed", report: result.answer });
            emitTurn({
              type: "turn.completed",
              answer: result.answer,
              ...cited(result.answer),
              usage: { ...usage },
              durationMs: elapsed(),
            });
            break;
          case "capped":
            emitRun({ type: "agent.capped", cap: result.cap ?? "steps" });
            emitTurn({
              type: "turn.completed",
              answer: result.answer,
              ...cited(result.answer),
              usage: { ...usage },
              durationMs: elapsed(),
            });
            break;
          case "cancelled":
            emitRun({
              type: "agent.failed",
              error: { kind: "cancelled", message: message("run.cancelled") },
            });
            emitTurn({ type: "turn.cancelled" });
            break;
          case "failed":
            emitRun({
              type: "agent.failed",
              error: result.error ?? { kind: "internal" as const, message: "failed" },
            });
            emitTurn({
              type: "turn.failed",
              error: result.error ?? { kind: "internal" as const, message: "failed" },
            });
            break;
        }
        // 只有答完或触顶的轮次才算进对话。
        // 失败和取消的轮次不继续用：半截的对话喂回去，模型会以为那些事已经做过了。
        const finished = result.status === "completed" || result.status === "capped";
        // 算历史大小时，如果下一步不携带推理，就把本轮推理总量减掉。
        // 不同服务商对推理的保留策略不同（见 client.keepsReasoning），这里按实际行为算。
        const measured =
          lastStep && overhead
            ? historySize(
                lastStep,
                this.options.client.keepsReasoning === "conversation" ? 0 : reasoning,
                overhead.system,
                overhead.tools,
              )
            : undefined;
        if (finished) {
          const kept = this.history;
          this.history = settled(result.messages, this.options.client);
          this.historyTokens = measured;
          // 如果这一轮改动过「它之前的历史」（比如为了装进窗口把旧结果换成了指针），
          // 那一整段都要重新落盘——本地文件里存的是改之前的版本。
          // 压缩之后同理：为压缩写下的内容，要用这一轮实际产生的结果替换掉。
          if (result.messages.slice(0, before).some((message, index) => message !== kept[index])) {
            replaced = this.history.slice(0, before);
          }
        } else if (replaced) {
          this.history = earlier;
          replaced = undefined;
        }
        const history = {
          ...(replaced ? { replaced } : {}),
          added: finished ? this.history.slice(before) : [],
          ...(finished && measured ? { tokens: measured } : {}),
        };
        signal?.removeEventListener("abort", abort);
        this.busy = false;
        queue.close();
        const { status, answer } = result;
        return {
          status,
          answer,
          durationMs: elapsed(),
          usage: { ...usage },
          messages: result.messages,
          runs,
          history,
          evidence: this.evidence.of(turn),
          ...(result.cap ? { cap: result.cap } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      });

    return { id: turn, events: queue, outcome, cancel: abort };
  }

  /**
   * 按需压缩历史：当「历史 + 本次问题」超过窗口一半时，把老轮次写成纪要。
   *
   * ── 为什么阈值是「一半」而不是「快到顶」──
   * 压缩本身要花一次模型调用，而且必须在主请求发出之前完成。等到接近窗口上限才压，
   * 剩下的空间已经不够主 agent 正常工作——刚压完又要压。提前到一半，留够余量。
   *
   * ── 压缩失败为什么不当作错误 ──
   * 压不了还有兜底：loop 里的 fitToWindow 会把旧结果换成指针。两条路都能腾空间，
   * 前者保信息、后者保结构。所以压缩失败只是「没用上更好的办法」，不是灾难。
   *
   * ── 两个信号参数为什么分开 ──
   * signal 负责「停下来」（用户取消，或准备阶段时间用完）；
   * cancelled 用来区分「用户取消」还是「时间到了」——用户取消要沉默退出，
   * 时间到了则要如实上报压缩没做成。
   *
   * 返回值：压缩成功给出新的历史与可能的 prefix（只有整段历史都被压掉时才有时），
   * 什么都没压则返回 undefined。
   */
  private async compactIfNeeded(
    question: string,
    signal: AbortSignal,
    cancelled: AbortSignal,
    emit: (event: Event) => void,
    count: (event: Event) => void,
  ): Promise<{ history: Message[]; prefix?: string } | undefined> {
    const window = this.options.main.contextWindow;
    if (window === undefined) return undefined;
    const plan = compactionPlan(this.history, question, window, this.historyTokens);
    if (!plan) return undefined;
    const turns = turnsOf(plan.summarize).length;
    emit({ type: "compaction.started", turns });
    const result = await compact(plan, window, this.options.client, this.options.summarySampling, signal);
    count({ type: "usage.updated", usage: result.usage });
    // A cancelled turn says so itself.
    if (cancelled.aborted) return undefined;
    if ("error" in result) {
      emit({ type: "compaction.failed", error: result.error });
      return undefined;
    }
    emit({
      type: "compaction.completed",
      turns,
      kept: turnsOf(plan.keep).length,
      ...(this.historyTokens !== undefined ? { tokensBefore: this.historyTokens } : {}),
    });
    return { history: result.history, ...(result.prefix ? { prefix: result.prefix } : {}) };
  }
}

/** A new session's id: a UUID v7, which sorts by when the session started. */
export function newSessionId(): string {
  return v7();
}

/** The shape of a session id: a UUID v7, lowercase, as newSessionId makes it. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * 从运行到「一个读者」的事件队列，保证顺序。
 *
 * ── 为什么用异步迭代器而不是回调 ──
 * 回调要处理「上游发得比下游读得快」的缓冲问题；异步迭代器天然带背压：
 * 没被 next() 取走的事件就排在队列里，一目了然。
 *
 * ── 为什么读到一半退出会取消整轮 ──
 * 读者走了就没人要结果了，继续跑纯属浪费。所以 return() 里调 onDetach 取消。
 * 这是「headless 输出管道断了就停止」的实现基础。
 */
export class EventQueue implements AsyncIterable<EventEnvelope> {
  private readonly items: EventEnvelope[] = [];
  private closed = false;
  private detached = false;
  private wake: (() => void) | undefined;

  constructor(private readonly onDetach: () => void) {}

  push(item: EventEnvelope): void {
    if (this.closed || this.detached) return;
    this.items.push(item);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<EventEnvelope> {
    return {
      next: async () => {
        while (!this.items.length && !this.closed && !this.detached) {
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
        }
        const item = this.items.shift();
        return item ? { done: false, value: item } : { done: true, value: undefined };
      },
      return: async () => {
        if (!this.closed) this.onDetach();
        this.detached = true;
        this.items.length = 0;
        this.wake?.();
        return { done: true, value: undefined };
      },
    };
  }
}

/**
 * 把「刚结束的这一轮」整理成「下一轮看到的样子」。
 *
 * 做三件事：
 * 1. 去掉推理内容（reasoning part）。
 * 2. 去掉服务商附带的、承载推理的不透明数据（由 settleReplay 决定去留）。
 * 3. 丢掉整理后变空的消息（只有推理没有正文的那种）。
 *
 * ── 为什么可以去掉推理 ──
 * 绝大多数服务商只要求「同一次运行内」把推理带回去；跨轮对话里，模型卡明确说
 * 多轮历史只需要保留最终输出。把上一轮的推理留着，既占窗口，还可能让模型以为自己
 * 还在上一轮的思路里。
 *
 * ── 什么情况下不去 ──
 * 有的服务商要求每一轮的推理都得带回去（keepsReasoning === "conversation"），
 * 那就原样返回，一个字都不动。
 */
export function settled(
  messages: Message[],
  { keepsReasoning, settleReplay }: Pick<ModelClient, "keepsReasoning" | "settleReplay"> = {},
): Message[] {
  if (keepsReasoning === "conversation") return messages;
  const settle = <T extends { replay?: Replay }>(item: T): T => {
    if (!item.replay || !settleReplay) return item;
    const { replay, ...rest } = item;
    const kept = settleReplay(replay);
    return (kept ? { ...rest, replay: kept } : rest) as T;
  };
  return messages.flatMap((message): Message[] => {
    if (message.role !== "assistant") return [message];
    const parts = message.parts.filter((part) => part.type !== "reasoning").map(settle);
    return parts.length ? [{ ...message, parts }] : [];
  });
}

/**
 * 从主 agent 最后一步的实际用量，反推「对话本身」有多大。
 *
 * 公式：输入 + 输出 − 推理 − 系统提示与工具的折算
 *
 * 每一项为什么要减：
 * - 推理：最后一步的 input 含本轮所有推理，但下一轮不带，不减会高估。
 * - 系统提示与工具：压缩减不掉这部分，不减会以为对话很大、压得过狠。
 *
 * overhead 按「散文的密度」折算（4 字符/token），而不是按代码或数字的密度。
 * 这样折出来的 token 数偏小，于是「对话大小」偏大——宁可高估对话，也不要低估，
 * 因为低估会导致压缩不及时、请求发不出去。
 */
function historySize(step: Usage, reasoning: number, system: string, tools: readonly ToolSpec[]): number {
  const overhead = Math.floor(requestChars(system, [], tools) / CONTEXT.savedCharsPerToken);
  return Math.max(0, step.inputTokens + step.outputTokens - reasoning - overhead);
}

/**
 * 跑 `work`，但一旦 signal 中止就立刻返回 `instead`。
 *
 * 典型用途是「读用户笔记」这种可选步骤：有结果就用，时间到了就不要了，
 * 不能因为它拖住整个问题。注意 work 本身不会被终止，只是不再等它。
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, instead: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(instead);
  let stop = () => {};
  const aborted = new Promise<T>((resolve) => {
    stop = () => resolve(instead);
    signal.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", stop));
}
