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
  /**
   * 主 agent 可以派的子 agent，和它可以载入的 skill。
   * 不给就没有——这是「条件装配」：没有可派的专家，`run_agent` 工具根本不会出现在工具表里。
   */
  agents?: readonly AgentFile[];
  skills?: readonly Skill[];
  /**
   * 恢复会话时，上一次跑到哪了。
   * 只在「接着旧会话」时给；新会话是 undefined。
   */
  restore?: RestoredState;
  /**
   * 写历史纪要用的采样参数。
   * 和主 agent 不同，摘要不需要思考——那只会多花 token 和时间。
   */
  summarySampling?: Sampling;
  /**
   * 跨会话保存的笔记、决策、教训。
   * 不给就完全不启用记忆——这时候系统只是「会查数据」，不会「记得上次判断得对不对」。
   */
  memory?: Memory;
  /**
   * 一个问题及其 agent 能用多少资源。
   * 不给就用默认值（只有步数护栏，不限 token 与时间）。
   */
  limits?: Limits;
  /**
   * 每个 agent 都有的「公共工具」，除了它自己的数据工具之外。
   * 典型是计算类（calc、correlation）和 evidence 工具。
   * 这些不给数据 agent 单独声明——它们对所有 agent 都一样，放这里一次装配。
   */
  core?: readonly Tool[];
  /**
   * 会话的结果记录（evidence）。
   * 不给就用引擎自己的一份（只在内存里，不落盘）——适合测试，生产必须传入持久化的那一份。
   */
  evidence?: EvidenceStore;
  /**
   * 有没有真人在等着回答主 agent 的问题。
   * 终端界面是 true，无界面批量跑是 false。
   * 这个值直接决定 `ask_user` 工具装不装——没人回答时装了就是死路。
   */
  asks?: boolean;
};

/**
 * 恢复会话时接着用的状态：对话本身，加上几个计数器。
 *
 * 为什么计数器也要恢复：
 * - seq 不接着，事件序号会重复，客户端会以为丢包。
 * - turns 不接着，轮次 id 会从 t1 重来，和旧轮次撞名。
 */
export type RestoredState = {
  history: Message[];
  /** 下一个事件信封的序号，以及到目前为止问过几个问题。 */
  seq: number;
  turns: number;
  /** 历史有多少 token，按模型上次数的为准；不知道就留空（下一轮会重新数）。 */
  historyTokens?: number;
  /** 这个会话是否已经提示过注册引导（提示过就不再提示）。 */
  nudged?: boolean;
  /**
   * 这次运行里会话是否已经「开始」过了。
   *
   * 为什么需要它：一轮之间引擎可能被替换（比如换了模型），新引擎不该再说一次
   * 「会话开始了」或「会话恢复了」——那会让界面重复出现开场提示。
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
 *
 * 还有一个不明显的用途：「压缩白做了」的检测。
 * 一轮开始前先存一份原始历史，如果这一轮最后失败了，压缩就等于白损，
 * 于是 replaced 被清空、历史回滚到 earlier。成功才坐实。
 */
type HistoryChange = {
  replaced?: Message[];
  added: Message[];
  /** 这一轮结束时历史有多大（按模型最后一步实际数出来的），下一轮据此判断要不要压缩。 */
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
  /** 这一轮各次运行记录下来的结果，按产生顺序。 */
  evidence: EvidenceRecord[];
  /** 从提问到这一轮结束的耗时（毫秒）。用单调时钟量，不受系统时间校准影响。 */
  durationMs: number;
};

export type Turn = {
  /** 这一轮在会话里的 id（"t1"、"t2"……）。会话文件靠它把事件归到对应轮次。 */
  id: string;
  /** 这一轮的事件流。读到一半退出等于取消这一轮（EventQueue 的 return 里会调 cancel）。 */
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

  /**
   * 提一个问题，返回这一轮的三样东西：事件流、结果、取消开关。
   *
   * ── 为什么返回三样而不是一个 Promise ──
   * 1. events：界面要边跑边显示，不能等全部结束。
   * 2. outcome：脚本只关心最后答案，直接 await 它。
   * 3. cancel：用户可以中途叫停。
   * 三者都指向同一轮，只是消费方式不同。
   *
   * ── 这个方法本身是同步的 ──
   * 它立刻返回，不等模型。真正的执行在 outcome 那条 Promise 链上跑。
   * 这样调用方可以先拿到事件流开始显示，不必等第一次模型返回。
   */
  ask(question: string, { signal, mode = "auto" }: AskOptions = {}): Turn {
    // ── 并发锁 ──
    // 同一个引擎同时只能跑一个问题。history 是共享的，两轮交错写会把对话顺序搞乱；
    // 界面也只有一条时间线。要并发就开多个 Engine 实例。
    if (this.busy) throw new Error(message("run.busy"));
    this.busy = true;
    // ── 命名 ──
    // turn 是轮次 id（t1、t2……），run 是这一次运行的 id（t1.main）。
    // 子 agent 的 run id 会是 t1.quant.1 这种形式，靠这两段构成层级。
    const turn = `t${++this.turns}`;
    const run = `${turn}.main`;
    // ── 两级取消 ──
    // controller 是这一轮自己的开关（cancel() 调它）。
    // 外面的 signal 是上层给的（比如进程要退出），要转发进来。
    // 先挂监听再查一次 aborted，是为了不丢「挂监听之前就已经取消」这种时序。
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();

    // 事件队列：读者走了就自动取消这一轮（见 EventQueue 的注释）。
    const queue = new EventQueue(abort);
    const { client, registry, main } = this.options;
    // ── 信封 ──
    // 引擎发的是「裸事件」，这里统一补上六样元信息：
    // v（协议版本）、seq（全局序号）、ts（时间）、session、turn、run/parent（哪次运行、父运行是谁）。
    // 客户端靠 seq 发现丢包，靠 run/parent 把子 agent 的事件挂到正确的位置。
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
    // 三种发事件的方式，区别只在「带不带 run 信息」：
    // emitTurn —— 轮次级事件（turn.started、compaction.started），不属于任何一次运行。
    // emitRun  —— 主 agent 运行的事件（见下）。
    // emitFor  —— 任意运行的通用版本（子 agent 用）。
    const emitTurn = (event: Event) => queue.push(envelope(event));
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    // 一个问题的时间从此刻起算（压缩与读笔记都算在内），token 也归这一轮。
    // 顺序很关键：如果从提问之前起算，准备阶段花的时间就不受约束了。
    const limits = this.options.limits ?? DEFAULT_LIMITS;
    const askedAt = Date.now();
    // 用单调时钟量这一轮耗时，不用墙钟：系统时间被校准时（NTP 回拨或前跳），
    // 墙钟差可能变成负数或一下子跳几小时，判断超时就会出错。
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    const questionEnds = limits.question.timeMs === undefined ? undefined : askedAt + limits.question.timeMs;
    // 把一次模型调用的用量累加进这一轮的总账。
    const count = (step: Usage) => addUsage(usage, step);
    // ── 所有运行的统一出口 ──
    // 主 agent 和每个子 agent 的事件都从这里出去，用量记的是整轮合计。
    // 顺带做两件「只在某个事件出现时才做」的事（见下面的注册引导与用量累加）。
    const emitFor = (run: string, parent: string | undefined, event: Event) => {
      queue.push(envelope(event, run, parent));
      // 本次会话里第一次因为「某项能力没有数据源」失败时，提示一次注册引导。
      // 只提示一次：反复提示会让界面变得嘈杂，而用户第一次已经看到了。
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
      // ── 用量累加为什么放在这里 ──
      // 每完成一步模型调用就累加一次，然后立刻推一个 usage.updated。
      // 这样界面上能实时看到「已经花了多少」，而不是等一轮结束才知道。
      // setAside 也要算：那些是被放弃的重试尝试，钱已经花了。
      if (event.type === "model.step.completed") {
        count(event.usage);
        if (event.setAside) count(event.setAside);
        queue.push(envelope({ type: "usage.updated", usage: { ...usage } }));
      }
    };
    // ── 为什么只留最后一次的用量 ──
    // 每一步的 input 都包含完整的历史，累加会重复计算同一个历史 N 次。
    // 所以只需要「最后一步的用量」——那一次的 input 就是当时完整的历史。
    // reasoning 单独累加，是因为要把它从 final 的那一次里减掉（下一轮不带推理）。
    let lastStep: Usage | undefined;
    let reasoning = 0;
    // 主 agent 这一路的出口：先记量，再转发给 emitFor。
    // 为什么要在这里先过一手：只有主 agent 的步数才是「历史的见证者」，
    // 子 agent 的 input 是它自己的上下文，不能拿来估主对话的大小。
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
    // ── 为什么还要第三个出口 ──
    // 压缩摘要、写教训这类调用不属于任何 run（没有 run id），但它们也花钱。
    // 如果走 emitRun，会被当成主 agent 的一步，把步数和历史估算都搞乱。
    // 所以它们走 emitAside：只把用量算进总账，不产生 run 级事件。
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
      // 用户原话交给记忆工具做来源校验：记录用户经历、提议画像都必须引用这里出现过的话。
      question,
    });
    const tools = [...runtime.tools(), ...(memory?.tools ?? [])];
    const data = new Set(registry.list().map((tool) => tool.name));
    // 主 agent 的系统提示是拼起来的：基础提示 + 有没有人可问 + 专家清单 + skill 清单 + 用户笔记 + 日期 + 模式说明。
    // 顺序有讲究：前面的部分每一轮都一样，放前面能让服务商的 prompt 缓存命中；
    // 会变的东西（用户笔记、日期）放后面，缓存失效的代价最小。
    // ── specWith 是个闭包，为什么 ──
    // 因为系统提示要等「用户笔记」读出来之后才能拼完，而 notes 是异步读的。
    // 做成闭包，就能在读笔记之前先把其他部分定好，读完后调用它拼出最终 spec。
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
    // ── 为什么准备阶段需要一个「更早的截止」 ──
    // AbortSignal.any 把两个信号合成一个：用户取消 / 准备阶段超时，任一触发就停。
    // 截止点 = 整轮截止 − 留给答案的时间（questionReserve）。
    // 所以压缩和读笔记必须在这之前完成，剩下的时间才够主 agent 办事和写答案。
    const preparing =
      questionEnds === undefined
        ? controller.signal
        : AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(Math.max(0, questionEnds - questionReserve(limits) - Date.now())),
          ]);
    // ── outcome 这条 Promise 链的三段 ──
    // 第一段（prepare）：可能压缩历史、读笔记、拼提示、建工具表，然后调 runAgent。
    // 第二段（收尾）：等子 agent 结束、关证据区、提交决策、发终止事件、更新历史。
    // 第三段：组装 TurnOutcome 返回给调用方。
    //
    // 为什么用 .then 链而不是 async/await 写成一整块：
    // 每一段的错误处理方式不同（第一段失败要转成 failed 而不是抛出），
    // 分开写更清楚。中间的 .catch 兜住第一段的任何异常。
    const outcome = this.compactIfNeeded(question, preparing, controller.signal, emitTurn, emitAside)
      .then(async (compacted) => {
        let asked = question;
        if (compacted) {
          replaced = compacted.history;
          this.history = compacted.history;
          before = compacted.history.length;
          // 所有历史轮次都被压掉时，纪要直接接在这次的问题前面，
          // 保证 messages 仍然以 user 开头——少了这一条，第一个请求结构就不合法。
          if (compacted.prefix) asked = `${compacted.prefix}\n\n---\n\n${question}`;
        }
        // 读用户笔记也受这个问题的时间约束；时间先到了就不要笔记，继续往下走。
        // 笔记是锦上添花，不该让整个问题因为读它而超时。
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
      // ── 为什么要 catch ──
      // 准备阶段的任何异常（压缩代码有 bug、笔记读取出奇怪的错）都不该让整个进程崩。
      // 转成一个「failed」的 AgentOutcome，后面的收尾逻辑照常跑，用户能收到一个明确的失败提示。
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
        // ── 等子 agent 的时限取两个里的小值 ──
        // toWall：这一轮还剩多少时间（不能超过它，否则主答案已经写完了还在等）。
        // subagentsStopMs：单次等待的硬上限（不被某个卡住的子 agent 无限拖住）。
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
        // ── 为什么这里要重新算一次历史大小 ──
        // 这一轮跑完，历史变了（多了本轮的消息）。下一轮要不要压缩，取决于「现在多大」。
        // 拿最后一步的实际用量反推，比本地估算准。
        // 如果下一步不携带推理（大多数服务商如此），就要把本轮推理总量减掉。
        const measured =
          lastStep && overhead
            ? historySize(
                lastStep,
                this.options.client.keepsReasoning === "conversation" ? 0 : reasoning,
                overhead.system,
                overhead.tools,
              )
            : undefined;
        // ── kept 与 settled 的对照 ──
        // kept 是「这一轮开始时的历史」（可能因为 fitToWindow 被改过，比如旧结果变成指针）。
        // settled(result.messages) 是「这一轮结束后的完整对话」，去掉推理之后的样子。
        // 两者对比就能发现「这一轮有没有改动过更早的内容」。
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
        // ── 失败或取消时回滚压缩 ──
        // 这一轮没成，那次压缩就白损了。回滚到压缩前的原始历史，
        // 下次提问重新判断要不要压——可能这次数据都不需要，压了反而丢信息。
        } else if (replaced) {
          this.history = earlier;
          replaced = undefined;
        }
        // ── 交给会话层落盘的三个字段 ──
        // replaced：被覆盖掉的那段（压缩，或旧结果变指针），要整段重写。
        // added：新增的那段（从 before 切到末尾），追加即可。
        // tokens：最新的历史大小，下次恢复时不必重新数。
        // 注意失败/取消时 added 是空数组——半截对话不写进历史。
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
    // 被取消的轮次会自己上报取消，这里不必再补一句。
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

  /**
   * ── 这个 while 循环在等什么 ──
   * 队列空、还没关、没人走：就挂起，等 push 或 close 来叫醒。
   * 「挂起」的实现是把 resolve 存到 this.wake，push 时调用它。
   * 这是最简的「事件通知」：不用回调列表，不用 EventEmitter，一个槽位够用——
   * 因为同一时刻只可能有一个读者在等。
   */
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
      /**
       * ── 读者提前退出时走这里 ──
       * for await 循环里 break 或抛异常，都会调 return()。
       * 此时：取消整轮（onDetach，也就是 ask 传进来的 abort）、清空剩余事件、叫醒可能挂起的 next。
       * 为什么不等自然结束：读者都走了，跑下去的结果没人收，白花钱。
       */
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
  // 服务商要求跨轮保留推理：原样返回，一个字不动（动了反而会被拒）。
  if (keepsReasoning === "conversation") return messages;
  // 否则先把每段 replay 交给服务商自己的 settleReplay 决定去留。
  // 为什么交给服务商而不是我们判断：replay 里是不透明数据，只有它知道哪些还能用。
  const settle = <T extends { replay?: Replay }>(item: T): T => {
    if (!item.replay || !settleReplay) return item;
    const { replay, ...rest } = item;
    const kept = settleReplay(replay);
    return (kept ? { ...rest, replay: kept } : rest) as T;
  };
  // ── 为什么要 flatMap 而不是 map ──
  // 因为某些 assistant 消息可能整条都是推理，去掉后什么都不剩。
  // 那种消息要整条丢掉（返回空数组），不能留一条空消息——空消息会被服务商拒收。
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
  // 已经中止就立刻返回兜底值，连 work 都不等。
  if (signal.aborted) return Promise.resolve(instead);
  let stop = () => {};
  const aborted = new Promise<T>((resolve) => {
    stop = () => resolve(instead);
    signal.addEventListener("abort", stop, { once: true });
  });
  // finally 里摘监听器：不摘的话，每个问题都会在同一个 signal 上留下一个监听器，
  // 长期运行会累积成内存泄漏。
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", stop));
}
