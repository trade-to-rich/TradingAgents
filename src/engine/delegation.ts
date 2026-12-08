// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 一轮（turn）往主 agent 的工具箱里加的东西：
 * `run_agent`（派一个子 agent 干活）、`use_skill`（载入一套方法）、
 * `update_plan`（给用户看计划），以及有真人在场时的 `ask_user`。
 *
 * ── 为什么这些不在全局工具表里，而在「轮」这一层 ──
 * 因为它们都需要「这一轮的上下文」：本轮起了哪些 agent、这一轮还能起几个、
 * 这一轮已经载过哪些 skill。放全局就变成跨轮共享状态，一轮取消后很难清理干净。
 * 挂在 TurnRuntime 上，一轮结束对象就没了，天然隔离。
 *
 * ── 为什么子 agent 要受限 ──
 * 两个限制，解决两个不同问题：
 * 1. subagentsPerQuestion 限制「起几个 agent」——防模型无限裂变，一轮派十个。
 * 2. turnDataCalls 信号量限制「所有 run 加起来同时发几个数据请求」——
 *    子 agent 各自都要查数据，不加这个的话，派三个 agent 等于把对数据源的压力乘以三。
 *    数据源有限频，乘法会直接把它打爆。所以限的是「并发」不是「总数」。
 *
 * ── 为什么报告也要记账 ──
 * 子 agent 的报告会被记录成一条 evidence（像任何工具结果一样）。
 * 后续再派别的 agent 时，可以用 {"ref":"e12"} 把这份报告整份交给它，
 * 不用让新 agent 自己再查一遍。这是「委派链」能省成本的关键。
 */

import { dirname } from "node:path";
import { z } from "zod";
import type { AgentFile } from "../agents/agent-file.js";
import type { CatalogEntry } from "../agents/catalog.js";
import { type AgentOutcome, type AgentSpec, type Caps, cacheKeyOf, runAgent } from "../agents/index.js";
import { AGENT_REPORT, briefWith, DATA_NOT_INSTRUCTIONS, REFERENCES } from "../agents/prompts.js";
import { readSkillFile, SKILL_PATH_CHARS } from "../agents/skill-dir.js";
import type { SkillFile } from "../agents/skill-file.js";
import {
  AGENT_TOOL,
  ASK_TOOL,
  type Clock,
  type Event,
  errorText,
  type Message,
  type ModelClient,
  message,
} from "../contracts/index.js";
import type { Limits } from "../contracts/limits.js";
import { CALLS, questionReserve } from "../contracts/limits.js";
import { type Writer, writersOf } from "../tools/evidence.js";
import type { EvidenceStore } from "../tools/evidence-store.js";
import { defineTool, type Tool, type ToolContext, ToolRefusalError, ToolRegistry } from "../tools/index.js";
import { resolveReferences } from "../tools/references.js";
import { renderResult } from "../tools/render.js";
import { REPORT, renderReport } from "../tools/report.js";

/** 一个 skill 以及它的来源：内置（文件已编译进来），或它在磁盘上 SKILL.md 的路径。 */
export type Skill = CatalogEntry<SkillFile>;

/**
 * 取 skill 附带的一个文件。
 *
 * 两条路径的分岔是「内置」与「用户自定义」的差别：
 * 内置 skill 的文件打进产物体里（resources），直接查表取；用户放的 skill 在磁盘上，现读。
 * 为什么要区分：产物是一个可执行文件，不能假设用户的目录结构；而内置的又不能每次去读盘。
 */
function skillFile(skill: Skill, file: string): string | undefined {
  if (skill.resources) return skill.files.includes(file) ? skill.resources[file] : undefined;
  return readSkillFile(dirname(skill.source), skill.files, file);
}

export type RunRecord = {
  run: string;
  agent: string;
  status: AgentOutcome["status"];
  messages: Message[];
};

type TurnRuntimeOptions = {
  session: string;
  turn: string;
  /** 主 agent 的 run id：每个子 agent 的 parent 都是它，事件树据此成型。 */
  main: string;
  client: ModelClient;
  /** 数据工具；这一轮会把 kind 为 data 的那些包进共享的调用限流里。 */
  data: readonly Tool[];
  /** Tools every agent has (compute and the evidence tool), outside the call limit. */
  core: readonly Tool[];
  /** The session's recorded results, which every run of the turn publishes to. */
  evidence: EvidenceStore;
  agents: readonly AgentFile[];
  skills: readonly Skill[];
  /** The calendar lines of the turn, given to every sub-agent as they are given to the main agent. */
  calendar: string;
  /** What every sub-agent's spec shares with the main agent's: its sampling and the model's window and input limit. */
  model: Pick<AgentSpec, "sampling" | "hurriedSampling" | "contextWindow" | "inputLimit">;
  /** Emit an event for a run (the engine wraps it in an envelope with that run and its parent). */
  emit: (run: string, parent: string | undefined, event: Event) => void;
  /** What the question and each agent may use. */
  limits: Limits;
  /** When the question's time runs out (Date.now() milliseconds), if it has a time limit. */
  questionEnds?: number;
  /** The whole turn's tokens so far, which the question's token limit counts. */
  spentTokens: () => number;
  /** Whether a person is there to answer the main agent's questions (the terminal UI). */
  asks?: boolean;
  /** The engine's clock, which every sub-agent's tools run on too. */
  clock: Clock;
};

export class TurnRuntime {
  readonly runs: RunRecord[] = [];
  /** 这一轮已经起了几个 agent，用来对 subagentsPerQuestion 计数。 */
  private started = 0;
  /** 这一轮载过的 skill 名。载过的不再重复载——正文已经在对话里了。 */
  private readonly loaded = new Set<string>();
  /** 这一轮主 agent 是否已经问过用户：只允许一次，因为人一次只答一组问题。 */
  private asked = false;
  /**
   * 这一轮是否已经收尾。
   *
   * 为什么需要这个开关：一轮结束时要把子 agent 都停掉，但停的那一刻，
   * 有的子 agent 可能刚好写完一条事件正要发。这些迟到的事件不该再进已经收尾的轮次——
   * 否则界面上会在「本轮已完成」之后又冒出新内容。closed 一置上，emit 就静默丢弃。
   */
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  /**
   * 还在跑、还没结束的 run，键是 run id，值是 agent 名。
   *
   * 这是「恰好结束一次」的凭据：谁先把它从这里删掉，谁就有资格发终止事件
   * （见 settle 与 close 的配合）。为什么用 Map 而不是 Set：close 时要按 id 找到 agent 名，
   * 好给被强停的那个补一条记录。
   */
  private readonly unfinished = new Map<string, string>();
  private readonly dataTools: Tool[];
  /** How each tool writes a recorded result a brief hands on. */
  private readonly writers: Map<string, Writer>;

  constructor(private readonly options: TurnRuntimeOptions) {
    // 整个轮次共用一个信号量：主 agent 和所有子 agent 的取数调用都从这里领票。
    // 注意限的是「同时进行中的请求数」，不是「总请求数」——限总量会让长任务跑到后面无票可领。
    const limit = new Semaphore(CALLS.turnDataCalls);
    this.dataTools = options.data.map((tool) =>
      tool.kind !== "data"
        ? tool
        : ({
            ...tool,
            run: (input: never, context: never) =>
              limit.with(
                () => (tool.run as (input: never, context: never) => Promise<never>)(input, context),
                (context as { signal: AbortSignal }).signal,
              ),
          } as Tool),
    );
    this.writers = writersOf([...options.data, ...options.core]);
  }

  /**
   * 主 agent 这一轮能调的全部工具。
   *
   * 注意条件装配：没有可派的 agent 就不给 run_agent，没有 skill 就不给 use_skill，没有真人不给 ask_user。
   * 为什么不一律给、让模型自己发现不可用：工具描述会占上下文。一个永远调不通的工具，
   * 等于每轮都在花 token 告诉模型一件没用的事。
   */
  tools(): Tool[] {
    const { agents, skills } = this.options;
    return [
      ...this.dataTools,
      ...this.options.core,
      ...(agents.length ? [this.agentTool()] : []),
      ...(skills.length ? [this.skillTool()] : []),
      ...(agents.length ? [this.planTool()] : []),
      ...(this.options.asks ? [this.askTool()] : []),
    ];
  }

  /**
   * 主 agent 提示词里那份「你的专家」清单。
   *
   * 只放一行名字 + 一句话描述，不放完整提示词。这是渐进披露的另一半：
   * 主 agent 靠这一句决定派不派，真正干活时才由那个 agent 自己带上完整提示词。
   * 全部提前塞进来的话，光专家提示词就占掉大半窗口。
   */
  agentList(): string {
    if (!this.options.agents.length) return "";
    return [
      "Your agents, research teams that each own a discipline and its tools (ask them with run_agent):",
      ...this.options.agents.map((agentFile) => `- ${agentFile.name}: ${agentFile.description}`),
    ].join("\n");
  }

  /** 可用 skill 的清单，同样只给名字和一句话描述，正文等 use_skill 时才载入。 */
  skillList(): string {
    if (!this.options.skills.length) return "";
    return [
      "Skills you can load with use_skill when a request calls for one:",
      ...this.options.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    ].join("\n");
  }

  private agentTool() {
    const { agents } = this.options;
    const names = agents.map((agentFile) => agentFile.name) as [string, ...string[]];
    return defineTool({
      name: AGENT_TOOL,
      // 描述里点明三件事，模型才知道什么时候该用它：独立上下文、自己的工具、返回带引用的报告。
      description:
        "Ask one of your agents (listed in your instructions) to research a brief: it works in its own context with its own tools, records its results like yours, and returns a report that cites them by id.",
      kind: "agent",
      parallelSafe: true,
      input: z.object({
        agent: z.enum(names).describe("The agent to ask"),
        title: z
          .string()
          .trim()
          .min(3)
          .max(CALLS.agentTitleChars)
          // title 只给人看，不进子 agent 的上下文。所以写明「agent never reads it」，
          // 否则模型会把关键信息写进 title 而不写进 brief，子 agent 就看不到。
          .describe(
            'What the person watching sees on this agent\'s row while it works: a few words naming its part of the question, such as "JPM valuation vs peers" or "Rates and the credit cycle". The agent never reads it; the brief is what it works from.',
          ),
        brief: z
          .string()
          .trim()
          .min(10)
          .max(CALLS.briefChars)
          // 这句话是全模块最重要的提示词约束之一：子 agent 是白纸。
          // 不写清「brief 是它知道的一切」，模型会以为子 agent 能看到上面的对话，写一句
          // 「分析一下刚才那个」就派出去，结果子 agent 完全不知道在说什么。
          // 后半句「what lies outside its part」同样关键：不划边界，三个 agent 会各自把全局做一遍。
          .describe(
            "The agent starts fresh, so the brief is all it knows of the question: the objective, what its report needs to answer, the sources to prefer or leave aside, and what lies outside its part (another agent's, or already known). Name the instrument and any date.",
          ),
        evidence: z
          .array(z.string().regex(/^e[1-9]\d*$/))
          .max(CALLS.briefRecords)
          .optional()
          // evidence 让「上一个 agent 的报告」能整份传给下一个，不用它自己再查。
          // 上限是 briefRecords（8 条），再多就变成把整个上下文搬过去了。
          .describe(
            "Ids of recorded results to give the agent whole with its brief, such as the analysts' reports it should argue from (e12)",
          ),
      }),
      output: REPORT,
      label: ({ agent }) => agent,
      render: renderReport,
      whole: true,
      run: async ({ agent, brief, evidence = [] }, context) => {
        const agentFile = agents.find((item) => item.name === agent) as AgentFile;
        // 先占坑再 await：模型一步里可能并行派好几个 agent，
        // 如果等 await 之后再检查数量，几个调用会同时通过检查，上限形同虚设。
        // 这里没有任何 await 就说把 started 加上去了，所以并发调用不会超。
        const most = this.options.limits.subagentsPerQuestion;
        if (most !== undefined && this.started >= most) {
          throw new ToolRefusalError(`This turn has used its ${most} agent runs; answer with what you have.`);
        }
        const given = this.given(evidence, context);
        // run id 形如 t3.quant.2：第 3 轮、quant 专家、这一轮的第 2 次。
        // 带序号是为了同一个 agent 被派多次时能区分——两次 quant 是两份独立上下文。
        const run = `${this.options.turn}.${agentFile.name}.${++this.started}`;
        const { client, main, emit } = this.options;
        emit(run, main, {
          type: "agent.started",
          agent: agentFile.name,
          label: agentFile.label,
          tier: agentFile.tier,
          model: client.model,
          ...(context.call ? { call: context.call } : {}),
        });
        // 子 agent 的系统提示是「自己的角色」+ 四段公共约束拼起来的。
        // 顺序不能乱：角色在最前（定义它是谁），后面依次是引用规则、数据不是指令、
        // 报告格式、今天的日期。公共段落放后面，是因为它们对所有 agent 都一样，
        // 相同的文字排在一起，服务商的 prompt 缓存更容易命中共有前缀。
        const child: AgentSpec = {
          name: agentFile.name,
          system: [
            agentFile.prompt,
            ...(this.options.core.length ? [REFERENCES] : []),
            DATA_NOT_INSTRUCTIONS,
            AGENT_REPORT,
            this.options.calendar,
          ].join("\n\n"),
          tools: [...agentFile.tools, ...this.options.core.map((tool) => tool.name)],
          caps: this.capsFor(agentFile),
          maxOutputTokens: this.options.limits.output.stepTokens,
          finalOutputTokens: this.options.limits.output.finalTokens,
          ...this.options.model,
        };
        // 子 agent 的工具表只有它自己声明的那些 + 公共核心工具。
        // 白名单是硬的：不在表里的工具，传进来会被 registry 以 unknown_tool 拒掉。
        // 为什么这么严：工具越少，模型越不容易挑错，上下文也越短。
        const registry = new ToolRegistry([
          ...this.dataTools.filter((tool) => agentFile.tools.includes(tool.name)),
          ...this.options.core,
        ]);
        this.unfinished.set(run, agentFile.name);
        const task = this.settle(agentFile, run, () =>
          runAgent(child, briefWith(brief, given), {
            client,
            registry,
            // closed 之后迟到的事件直接丢掉，不再写进已收尾的轮次。
            emit: (event) => {
              if (!this.closed) emit(run, main, event);
            },
            signal: context.signal,
            spentTokens: this.options.spentTokens,
            evidence: (step, signal) => this.options.evidence.scope(this.options.turn, run, step, signal),
            cacheKey: cacheKeyOf(this.options.session, agentFile.name),
            clock: this.options.clock,
          }),
        );
        this.pending.add(task);
        try {
          const result = await task;
          // 只有答完或触顶才算有报告。失败/取消要把原因抛出去，
          // 让上层把这个工具调用记成失败（模型能读到原因），而不是当成一份空报告。
          if (result.status !== "completed" && result.status !== "capped") throw new Error(result.reason);
          return {
            payload: { agent: agentFile.name, status: result.status, report: result.report },
            // syncs: true 的理由：报告正文本来就在会话事件流里，事件流会同步，
            // 所以这条 evidence 的负载跟着同步不泄露任何新东西。
            provenance: { source: agentFile.label, syncs: true },
            summary: result.summary,
          };
        } finally {
          this.pending.delete(task);
        }
      },
    });
  }

  /**
   * 把 brief 里点名的那些 evidence，按「它当初是谁写的」原样交给子 agent。
   *
   * 为什么用「原来那个工具的 render」而不是 JSON：子 agent 需要看到和主 agent 一样的排版，
   * 否则同一份数据两种写法，判断可能不一致。
   *
   * 为什么在 run 开始之前就校验、而不是边跑边发现：子 agent 开工后才发现某条证据取不到，
   * 要么白跑一轮，要么在报告里含糊其辞。提前拒绝更干净。
   */
  private given(ids: readonly string[], context: ToolContext): string[] {
    if (!ids.length) return [];
    const scope = context.evidence;
    if (!scope) throw new ToolRefusalError("Recorded results cannot be handed on here.");
    return [...new Set(ids)].map((id) => {
      const resolved = resolveReferences({ ref: id }, scope, scope);
      const record = scope.get(id);
      if (!resolved.ok || !record)
        throw new ToolRefusalError(resolved.ok ? `There is no result ${id}.` : resolved.error);
      const writer = this.writers.get(record.tool);
      return renderResult({
        id,
        tool: record.tool,
        label: record.label,
        provenance: record.provenance,
        payload: resolved.value,
        ...(writer?.table ? { table: writer.table } : {}),
        ...(writer?.render ? { render: writer.render } : {}),
      });
    });
  }

  /**
   * 把一个子 agent 跑到结束，并且保证「恰好结束一次」：一条记录 + 一个终止事件。
   *
   * 这个「恰好一次」是全模块最微妙的地方，因为终止有两条可能的路径：
   *   A. 子 agent 自己跑完，走到这里；
   *   B. 本轮 close() 时它还没完，被强制收尾。
   * 两条路径并发时，如果不做仲裁，就会出现「两个终止事件」或「一个都没有」。
   *
   * 仲裁靠 unfinished.delete(run) 的返回值：Map.delete 只有在键确实存在时才返回 true。
   * 谁拿到 true，谁负责发终止事件；拿到 false 说明被别人抢先收了，自己什么都不做。
   * 这比加锁简单，而且天然幂等——重复调用不会出错。
   */
  private async settle(
    agentFile: AgentFile,
    run: string,
    work: () => Promise<AgentOutcome>,
  ): Promise<{ status: AgentOutcome["status"]; report: string; summary: string; reason: string }> {
    const { main, emit } = this.options;
    let outcome: AgentOutcome;
    try {
      outcome = await work();
    } catch (error) {
      outcome = {
        status: "failed",
        answer: "",
        usage: { inputTokens: 0, outputTokens: 0 },
        messages: [],
        error: { kind: "internal", message: errorText(error) },
      };
    }
    // delete 返回 false：说明 close() 已经把这条收掉了（等够了时间，它还没结束）。
    // 这里什么都不做——终止事件已经发过了，再发一个会让界面出现两个结尾。
    if (!this.unfinished.delete(run))
      return { status: "cancelled", report: "", summary: "", reason: "cancelled" };
    const report = outcome.answer.trim();
    // 状态说「完成」但一个字没写，不能当真：没报告就是没报告。
    // 为什么要拦这个：空报告交给主 agent，它会当成「查过了但没有结论」，
    // 实际上是这个子 agent 出了状况。改成 failed 并说明原因，主 agent 才有可能重派或换个方式。
    if (!report && (outcome.status === "completed" || outcome.status === "capped")) {
      outcome = {
        ...outcome,
        status: "failed",
        error: { kind: "no_report", message: message(noReportReason(outcome)) },
      };
    }
    this.runs.push({ run, agent: agentFile.name, status: outcome.status, messages: outcome.messages });
    const finish = (event: Event) => emit(run, main, event);
    switch (outcome.status) {
      case "completed":
      case "capped": {
        if (outcome.status === "completed") finish({ type: "agent.completed", report });
        else finish({ type: "agent.capped", cap: outcome.cap ?? "steps", report });
        return { status: outcome.status, report, summary: firstLine(report), reason: "" };
      }
      case "cancelled":
        finish({ type: "agent.failed", error: { kind: "cancelled", message: message("run.cancelled") } });
        return { status: "cancelled", report: "", summary: "", reason: "cancelled" };
      case "failed": {
        const error = outcome.error ?? { kind: "failed" as const, message: message("run.noReason") };
        finish({ type: "agent.failed", error });
        return {
          status: "failed",
          report: "",
          summary: "",
          reason: `the ${agentFile.name} agent failed: ${error.message}`,
        };
      }
    }
  }

  /**
   * 等这一轮启动的所有子 agent 结束，最多等 `ms`。
   *
   * 为什么不是无限等：主 agent 已经写完答案了，不能再被某个卡住的子 agent 拖住。
   * 但也不能直接杀——要给它一点时间优雅收尾（响应 abort 信号、把报告写完）。
   * 所以是「等一会儿，再不管」。
   *
   * 等完之后 closed = true：此后迟到的事件全部丢弃（见 emit 里的判断）。
   * 还在跑的那些按 cancelled 收尾，各补一条记录和终止事件，保证每个 run 都有结局。
   */
  async close(ms: number = CALLS.subagentsStopMs): Promise<RunRecord[]> {
    await Promise.race([
      Promise.allSettled([...this.pending]),
      new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
    ]);
    this.closed = true;
    // 这里遍历 unfinished 并补收尾，与 settle 里的 delete 是同一套仲裁：
    // 谁先删到谁负责。如果 settle 恰好在同一时刻跑完，它的 delete 会返回 false，
    // 于是它不再发事件；反过来，这里先跑，settle 后来发现键没了也就不发。
    for (const [run, agent] of this.unfinished) {
      this.runs.push({ run, agent, status: "cancelled", messages: [] });
      this.options.emit(run, this.options.main, {
        type: "agent.failed",
        error: { kind: "cancelled", message: message("run.cancelled") },
      });
    }
    this.unfinished.clear();
    return [...this.runs];
  }

  /**
   * 子 agent 的预算：它自己的限额，加上「必须比主 agent 更早停」这条硬约束。
   *
   * 为什么要提前停：主 agent 拿到报告后还要写答案。子 agent 卡到最后一刻才交报告，
   * 主 agent 就没时间用它了。所以子 agent 的时间上限比整轮的截止再早一点
   * （reserve 的四分之三处），留出主 agent 收尾的空间。
   */
  private capsFor(agentFile: AgentFile): Caps {
    const own = this.options.limits.agents[agentFile.name] ?? {};
    const ends = this.options.questionEnds;
    // Done before the main agent stops gathering (a quarter of its reserve earlier), so its report reaches the main agent.
    const reserve = questionReserve(this.options.limits);
    const left =
      ends === undefined ? undefined : Math.max(0, Math.floor(ends - reserve - reserve / 4 - Date.now()));
    const timeMs =
      own.timeMs === undefined ? left : left === undefined ? own.timeMs : Math.min(own.timeMs, left);
    return {
      steps: own.steps ?? agentFile.steps,
      ...(own.tokens !== undefined ? { tokens: own.tokens } : {}),
      ...(this.options.limits.question.tokens !== undefined
        ? { turnTokens: this.options.limits.question.tokens }
        : {}),
      ...(timeMs !== undefined ? { timeMs } : {}),
    };
  }

  private skillTool() {
    const { skills } = this.options;
    const names = skills.map((skill) => skill.name) as [string, ...string[]];
    return defineTool({
      name: "use_skill",
      description:
        // 「which you then follow with your other tools」这句很关键：
        // skill 不提供新工具，只提供方法。不写明的话，模型可能以为载入后就有了一套新能力。
        "Load a skill: a method for a kind of request, which you then follow with your other tools. Its files " +
        "(references, assets) are listed with it; read one by giving its path as `file`. A long one comes in " +
        "parts: continue with the `from` its part names.",
      input: z.object({
        name: z.enum(names).describe("The skill"),
        file: z
          .string()
          .min(1)
          .max(SKILL_PATH_CHARS)
          .optional()
          .describe("One of the skill's files, by the path it lists"),
        from: z.number().int().min(0).default(0).describe("Where the previous part said to continue"),
      }),
      kind: "control",
      parallelSafe: true,
      run: async ({ name, file, from }) => {
        const skill = skills.find((item) => item.name === name) as Skill;
        const summary = message("tool.skill", { name: skill.name });
        const part = (tag: string, text: string, head: string[]) => {
          const end = Math.min(text.length, from + CALLS.textChars);
          const rest = end < text.length;
          return [
            `<${tag}>`,
            ...head,
            text.slice(from, end),
            ...(rest
              ? [`continue: use_skill with name=${name}${file ? `, file=${file}` : ""}, from=${end}`]
              : []),
            `</${tag.split(" ")[0]}>`,
          ].join("\n");
        };
        if (file !== undefined) {
          const text = skillFile(skill, file);
          if (text === undefined) {
            throw new ToolRefusalError(
              skill.files.length
                ? `${skill.name} has no file ${file}; its files are ${skill.files.join(", ")}.`
                : `${skill.name} has no files.`,
            );
          }
          return { text: part(`skill_file name="${skill.name}" path="${file}"`, text, []), summary };
        }
        // 同一轮里重复载同一个 skill：正文已经在对话里了，再塞一遍纯属浪费 token。
        // 所以返回一句「已加载」，让模型回头去看前面的内容，而不是重发全文。
        if (from === 0 && this.loaded.has(name))
          return { text: message("tool.skillLoaded", { name }), summary };
        if (from === 0) this.loaded.add(name);
        const files = skill.files.length && from === 0 ? [`Files: ${skill.files.join(", ")}`, ""] : [];
        return { text: part(`skill_content name="${skill.name}"`, skill.body, files), summary };
      },
    });
  }

  private askTool() {
    return defineTool({
      name: ASK_TOOL,
      description: [
        "Ask the user up to three short questions, each with choices, when their answer changes what research is done and it can neither be assumed reasonably nor found with a lookup: which of several listings a name means, the horizon or position a question is about, which variant of a plan they want.",
        "Make a question precise before asking it (look up the listings a name could mean, so the choices are real ones).",
        "Asking ends your turn: the user sees each question with its choices and a field for an answer of their own, and their reply comes as their next message.",
        "One question is usually enough; put the choice you recommend first.",
      ].join(" "),
      input: z.object({
        questions: z
          .array(
            z.object({
              header: z
                .string()
                .trim()
                .min(1)
                .max(16)
                .describe("A label of a word or two, such as Instrument"),
              question: z.string().trim().min(1).max(300),
              options: z
                .array(
                  z.object({
                    label: z.string().trim().min(1).max(60).describe("The choice in one to five words"),
                    note: z.string().trim().max(120).optional().describe("What the choice means, briefly"),
                  }),
                )
                .min(2)
                .max(4),
            }),
          )
          .min(1)
          .max(3),
      }),
      kind: "control",
      parallelSafe: false,
      run: async ({ questions }) => {
        // 一轮只允许问一次：人一次只能答一组问题，问完这轮就结束了。
        // 模型如果连问两次，第二次会被拒，提示它别再问、用已有的答案继续。
        if (this.asked) throw new ToolRefusalError(message("tool.askedAlready"));
        this.asked = true;
        this.options.emit(this.options.main, undefined, { type: "question.asked", questions });
        // ends 会让整次运行在这里结束：问题交给用户，用户的回答作为下一条消息进来。
        // 为什么用 ends 而不是直接返回：模型这一步可能还调了别的工具，
        // ends 让 loop 在所有调用跑完之后统一收尾，不会打断同一步的其他调用。
        return {
          text: message("tool.askShown"),
          summary: message("tool.asked", { count: questions.length }),
          ends: message("ask.questions", { questions }),
        };
      },
    });
  }

  private planTool() {
    return defineTool({
      name: "update_plan",
      description:
        "Show the user your plan for this request as a short list of steps, and update it as steps finish.",
      input: z.object({
        steps: z
          .array(
            z.object({
              text: z.string().trim().min(1).max(200),
              status: z.enum(["pending", "active", "done", "skipped"]),
            }),
          )
          .min(1)
          .max(12),
      }),
      kind: "control",
      runsAtCap: true,
      parallelSafe: false,
      run: async ({ steps }) => {
        this.options.emit(this.options.main, undefined, { type: "plan.updated", steps });
        return { text: "Plan shown.", summary: message("tool.plan", { count: steps.length }) };
      },
    });
  }
}

/** Why a run that ended wrote no report: cut at the output limit, out of time at the wall, or empty. */
function noReportReason(outcome: AgentOutcome): "run.noReportCut" | "run.noReportTime" | "run.noReportEmpty" {
  if (outcome.finish === "length") return "run.noReportCut";
  if (outcome.finish === undefined) return "run.noReportTime";
  return "run.noReportEmpty";
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const plain = line.replace(/[#*_`>]/g, "").trim();
  return plain.length > 120 ? `${plain.slice(0, 119)}…` : plain || message("app.reportWritten");
}

/**
 * 信号量：最多 `limit` 个任务同时跑，其余按顺序排队。
 *
 * 两个设计细节值得注意：
 *
 * 1. 结束时把许可「直接交给队首」，而不是先 active-- 再让队首去争。
 *    否则在这两步之间可能挤进一个新来的任务，抢走刚释放的许可——排队顺序就乱了。
 * 2. 排队的任务如果信号被取消，直接从队列里移除并拒绝，不占用许可。
 *    否则取消的请求会一个一个占着票不放，把后面真的想跑的任务全堵死。
 *
 * 它和「限流」不是一回事：这里限的是同时进行数，不是总量。总量限制会让长任务
 * 跑到后半段无票可领，而这里只要有任务结束就有票空出来。
 */
export class Semaphore {
  private active = 0;
  private readonly waiting: { start: () => void; cancel: () => void }[] = [];

  constructor(private readonly limit: number) {}

  async with<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    // 进来就已被取消：不排队，直接拒。
    if (signal?.aborted) throw new Error("cancelled");
    if (this.active < this.limit) this.active++;
    else {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          start: () => {
            signal?.removeEventListener("abort", waiter.cancel);
            resolve();
          },
          cancel: () => {
            this.waiting.splice(this.waiting.indexOf(waiter), 1);
            reject(new Error("cancelled"));
          },
        };
        this.waiting.push(waiter);
        signal?.addEventListener("abort", waiter.cancel, { once: true });
      });
    }
    try {
      return await task();
    } finally {
      // 队首有人就把许可转给它（它是 start()，不改 active）；
      // 队空了才真正把计数减一。保证任何时刻 active 都等于「正在跑的任务数」。
      const next = this.waiting.shift();
      if (next) next.start();
      else this.active--;
    }
  }
}
