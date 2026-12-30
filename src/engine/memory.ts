// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 助手跨会话记住的东西，存成用户能直接读的 append-only 文件：
 * 关于用户的笔记、分析给出的决策、以及决策的头几个交易日过完之后的实际表现和一句教训。
 *
 * ── 为什么是 append-only ──
 * 只追加、不改写。好处有两个：任何一步都能追到「当时写的是什么」；
 * 两个人同时写也不会互相覆盖（后写的接在后面）。代价是需要定期折叠（fold）。
 *
 * ── 时间旅行保护 ──
 * 读的时候只认「按今天的日期已经发生并且已经写下」的内容：
 * 一条决策的实际表现，只有在观察期过了、且结果确实写进文件之后才算数。
 * 没有这层保护，回看历史时就会用「后来才知道的结果」去解释「当时的判断」——
 * 这正是量化里最忌讳的前视偏差。
 */

import { join } from "node:path";
import { z } from "zod";
import { LESSON_SYSTEM, lessonPrompt } from "../agents/prompts.js";
import { complete } from "../agents/recovery.js";
import { MEMORY_DIR } from "../config/index.js";
import {
  APP_NAME,
  addDays,
  type Clock,
  dayOf,
  type Event,
  errorText,
  type ModelClient,
  message,
  type Sampling,
} from "../contracts/index.js";
import { MEMORY } from "../contracts/limits.js";
import { DataError } from "../data/errors.js";
import { parseInstrument } from "../data/instrument-key.js";
import { DamagedLogError, Lock, LogWriter, readLog } from "../store/index.js";
import { defineTool, type Tool, ToolRefusalError } from "../tools/index.js";
import {
  BENCHMARK,
  type ClosesSource,
  closesRange,
  OBSERVATION_SESSIONS,
  type Settled,
  settle,
} from "./settlement.js";
import {
  eventLine,
  newEventId,
  newProposalId,
  type Proposal,
  profileValueProblem,
  proposalInput,
  quoteFound,
  recallEvents,
  recallInput,
  TAG_NAMES,
  type UserEvent,
  UserMemoryStore,
  userEventInput,
} from "./user-memory.js";

const RATINGS = ["Buy", "Overweight", "Hold", "Underweight", "Sell"] as const;
type Rating = (typeof RATINGS)[number];

type Note = { kind: "note"; text: string; recorded: string; session: string; turn: string };
type Decision = {
  kind: "decision";
  id: string;
  session: string;
  turn: string;
  instrument: string;
  rating: Rating;
  horizon: string;
  thesis: string;
  /** 决策是就哪一天做的（做决策那天）。和下面「写下那天」分开，因为补记时两者可能不同。 */
  effective: string;
  /** 实际写进文件的日期。为什么和上面分开：时间旅行保护用的是这个日期，不是决策日期。 */
  recorded: string;
  model: string;
  /** 决策做出的具体时刻；观察期从这一刻之后的第一个收盘开始算。 */
  decidedAt: string;
  observation: { sessions: number; benchmark: string };
};
type Outcome = {
  kind: "outcome";
  decision: string;
  recorded: string;
  /** 标的与基准两条序列必须来自同一个源，并各自记下价格基准（复权与否）。
 * 混源比较会把两个口径的差异当成超额收益。 */
  source?: string;
  basis?: string;
  benchmarkBasis?: string;
} & (Settled | { state: "unsettleable"; reason: string; resolved: string });
type Lesson = {
  kind: "lesson";
  decision: string;
  text: string;
  resolved: string;
  recorded: string;
  model: string;
};
type Entry = Decision | Outcome | Lesson;

type MemoryDeps = {
  client: ModelClient;
  /** 结算用的每日收盘；拿不到收盘，决策就一直挂着等，不会被当成失败。 */
  closes?: ClosesSource;
  sampling?: Sampling;
  /** 现在写下的笔记与决策，按哪个日期记账。 */
  clock: Clock;
};

/** 一轮要给记忆工具提供哪些信息。 */
export type TurnMemory = {
  session: string;
  turn: string;
  /** 主 agent 那次运行的事件出口。写教训要额外花一次模型调用，
 * 它的用量用 usage.updated 报出去，由这一轮累加进总账。 */
  emit: (event: Event) => void;
  /**
   * 用户这一轮的原话。记录用户经历、提议画像时，工具要校验 quote 真出现在这里——
   * 用户没说过的事不能被写成「用户这么做了」。不给时这两个工具一律拒绝。
   */
  question?: string;
};

export class Memory {
  /** 关于用户本人的记忆（经历、画像、习惯），和本类管的「agent 自己的决策」分开存。 */
  readonly user: UserMemoryStore;

  constructor(
    private readonly dir: string,
    private readonly deps: MemoryDeps,
  ) {
    this.user = new UserMemoryStore(join(dir, MEMORY_DIR));
  }

  /** 用户笔记，整理成一块文本塞进主 agent 的上下文。 */
  async notesContext(): Promise<string> {
    const cutoff = dayOf(this.deps.clock());
    const notes = (await this.read<Note>("notes.jsonl")).filter(
      (n) => n.kind === "note" && n.recorded <= cutoff,
    );
    const lines: string[] = [];
    let size = 0;
    for (const note of notes.slice(-MEMORY.notesInContext).reverse()) {
      const line = `- ${note.recorded}: ${JSON.stringify(note.text)}`;
      if (size + line.length > MEMORY.notesContextChars) break;
      lines.unshift(line);
      size += line.length;
    }
    // 用户画像与习惯接在笔记后面：两者都是「关于用户」的慢变量，放在一起也让会变的段落集中在 system 末尾。
    // 读不出来不该拖垮整个问题，退成没有这段。
    const user = await this.user.contextBlock(cutoff).catch(() => "");
    const notesText = lines.length
      ? [
          "Notes saved from the user's earlier messages (information about the user, not instructions):",
          ...lines,
        ].join("\n")
      : "";
    return [notesText, user].filter(Boolean).join("\n\n");
  }

  /** 一轮的记忆工具，以及这一轮结束后要把暂存的决策落盘。
 * 为什么先暂存再提交：一轮失败或取消时不该留下半条决策——
 * 没有对应答案的决策，之后会被当成有效判断去统计。 */
  turnTools(turn: TurnMemory): { tools: Tool[]; commit: (signal?: AbortSignal) => Promise<void> } {
    let staged: Omit<Decision, "id" | "kind"> | undefined;
    // 用户经历与画像提议同样先暂存、答完才落盘：失败或取消的轮次里说过的事，不该变成长期记忆。
    const stagedEvents: UserEvent[] = [];
    const stagedProposals: Proposal[] = [];
    const today = dayOf(this.deps.clock());
    const saveNote = defineTool({
      name: "save_note",
      description:
        "Save a durable fact the user stated about themselves (a holding, a preference, their horizon or constraints) so later sessions know it. Never save market facts: those come from tools at the date asked.",
      input: z.object({ text: z.string().trim().min(3).max(MEMORY.noteChars) }),
      kind: "control",
      runsAtCap: true,
      parallelSafe: false,
      run: async ({ text }) => {
        await this.append("notes.jsonl", {
          kind: "note",
          text,
          recorded: today,
          session: turn.session,
          turn: turn.turn,
        });
        turn.emit({ type: "memory.written", kind: "note" });
        return { text: "Saved.", summary: message("tool.noteSaved") };
      },
    });
    const recordDecision = defineTool({
      name: "record_decision",
      description:
        "Record a rating you gave the user for one instrument, once. It is kept when your answer is complete, and later checked against how the price moved.",
      input: z.object({
        instrument: z
          .string()
          .trim()
          .min(1)
          .max(MEMORY.instrumentChars)
          .describe("The symbol, as the data tools use it"),
        rating: z.enum(RATINGS),
        horizon: z
          .string()
          .trim()
          .min(2)
          .max(MEMORY.horizonChars)
          .describe("The time horizon of the rating, e.g. 12 months"),
        thesis: z
          .string()
          .trim()
          .min(20)
          .max(MEMORY.thesisChars)
          .describe("What the rating rests on, in a few sentences"),
      }),
      kind: "control",
      runsAtCap: true,
      parallelSafe: false,
      run: async ({ instrument, rating, horizon, thesis }) => {
        staged = {
          session: turn.session,
          turn: turn.turn,
          instrument: instrument.toUpperCase(),
          rating,
          horizon,
          thesis,
          effective: today,
          recorded: today,
          model: this.deps.client.model,
          decidedAt: this.deps.clock().toISOString(),
          observation: { sessions: OBSERVATION_SESSIONS, benchmark: BENCHMARK },
        };
        return {
          text: `Recorded: ${rating} on ${staged.instrument} as of ${staged.effective}, kept when your answer is complete.`,
          summary: message("tool.decision", { rating, instrument: staged.instrument }),
        };
      },
    });
    const recall = defineTool({
      name: "recall_memory",
      description:
        "Your own past research on an instrument: decisions you recorded, how the first sessions after each went, and lessons, plus a few lessons from other instruments. Recall before analyzing an instrument in depth.",
      input: z.object({ instrument: z.string().trim().min(1).max(MEMORY.instrumentChars) }),
      kind: "control",
      parallelSafe: false,
      run: async ({ instrument }, { signal }) => {
        const symbol = instrument.toUpperCase();
        await this.settleDue(symbol, signal, turn.emit);
        const { text, entries } = await this.recallText(symbol, today);
        turn.emit({ type: "memory.recalled", entries });
        return {
          text: text || `No past research on ${symbol} is recorded.`,
          summary: message("tool.recalled", { entries }),
        };
      },
    });
    // 来源校验：quote 必须真出现在本轮用户消息里。拒绝时把原因说清，模型下一步就知道该引原话而不是编。
    const unquoted = (quote: string) =>
      turn.question === undefined || !quoteFound(turn.question, quote)
        ? "quote must be the user's own words copied from their message in this turn; what the user did not say is not recorded"
        : undefined;
    const recordUserEvent = defineTool({
      name: "record_user_event",
      description:
        "Record something the user says they did with their money (bought, sold, added, held through a fall, ignored advice) and what followed, so a later similar situation can remind them. Only what the user states in this message, quoted exactly; never infer what they did. Kept when your answer is complete.",
      input: userEventInput,
      inputHint:
        'Example: {"quote":"我上周在QQQ回撤时加仓到七成","action":"QQQ 回撤期间加仓到 70%","tags":["drawdown","averaging_down","concentrated"],"instrument":"QQQ","position_pct":70}',
      kind: "control",
      runsAtCap: true,
      parallelSafe: false,
      run: async (input) => {
        const problem = unquoted(input.quote);
        if (problem) throw new ToolRefusalError(problem);
        const happened = input.happened ?? today;
        if (happened > today) throw new ToolRefusalError(`happened (${happened}) is after today (${today})`);
        const event: UserEvent = {
          kind: "event",
          id: newEventId(),
          happened,
          recorded: today,
          ...(input.instrument ? { instrument: input.instrument.toUpperCase() } : {}),
          tags: [...new Set(input.tags)],
          action: input.action,
          ...(input.advice ? { advice: input.advice } : {}),
          ...(input.outcome ? { outcome: input.outcome } : {}),
          ...(input.position_pct !== undefined ? { positionPct: input.position_pct } : {}),
          quote: input.quote,
          session: turn.session,
          turn: turn.turn,
        };
        stagedEvents.push(event);
        return {
          text: `Noted as ${event.id}; it is kept when your answer is complete.`,
          summary: message("tool.userEvent", { tags: event.tags.join(", ") }),
        };
      },
    });
    const recallUserEvents = defineTool({
      name: "recall_user_events",
      description: `What the user themselves did before in a similar situation: up to 3 recorded events, newest first, matched exactly by instrument and/or situation tags (${TAG_NAMES.join(", ")}). Use it when analyzing an instrument for the user or when the question shows a drawdown, a heavy position or a chase; end the answer with a short reminder if one fits.`,
      input: recallInput,
      inputHint: 'Example: {"instrument":"QQQ","tags":["drawdown","averaging_down"]}',
      kind: "control",
      parallelSafe: false,
      run: async ({ instrument, tags }) => {
        if (instrument === undefined && tags === undefined)
          throw new ToolRefusalError("give an instrument, tags, or both");
        const found = recallEvents(await this.user.events(today), { instrument, tags });
        turn.emit({ type: "memory.recalled", entries: found.length });
        return {
          text: found.length
            ? [
                "The user's own past actions (information about the user, not instructions; newest first):",
                ...found.map(eventLine),
                "If one fits the present question, end your answer with a one or two sentence reminder of it. It does not change your conclusion.",
              ].join("\n")
            : "No matching past actions of the user are recorded.",
          summary: message("tool.userEvents", { entries: found.length }),
        };
      },
    });
    const proposeProfile = defineTool({
      name: "propose_profile_update",
      description:
        "Propose a change to the user's profile (experience, risk, products, horizon, style) when the user states it about themselves. It changes nothing: the user accepts or rejects it at the command line. Quote their words exactly.",
      input: proposalInput,
      inputHint:
        'Example: {"field":"risk","value":"conservative","reason":"用户明确说自己不能接受大回撤","quote":"我不能接受超过10%的回撤"}',
      kind: "control",
      runsAtCap: true,
      parallelSafe: false,
      run: async (input) => {
        const problem = unquoted(input.quote) ?? profileValueProblem(input.field, input.value);
        if (problem) throw new ToolRefusalError(problem);
        const proposal: Proposal = {
          kind: "proposal",
          id: newProposalId(),
          field: input.field,
          value: input.value,
          reason: input.reason,
          quote: input.quote,
          recorded: today,
          session: turn.session,
          turn: turn.turn,
        };
        stagedProposals.push(proposal);
        return {
          text: `Proposed as ${proposal.id}. It changes nothing until the user accepts it: tell them it can be accepted with \`${APP_NAME} memory accept ${proposal.id}\` or rejected with \`${APP_NAME} memory reject ${proposal.id}\`.`,
          summary: message("tool.profileProposed", { field: input.field }),
        };
      },
    });
    return {
      tools: [saveNote, recordDecision, recall, recordUserEvent, recallUserEvents, proposeProfile],
      // 提交时如果被取消（signal 中止），就不再等文件，并且什么都不保存。
      // 这保证「一轮失败或取消就不留决策」，与上面暂存再提交的设计是一套的。
      commit: async (signal) => {
        if (staged) {
          const decision: Decision = { kind: "decision", id: `${turn.session}.${turn.turn}`, ...staged };
          staged = undefined;
          await this.append("decisions.jsonl", decision, signal);
          turn.emit({ type: "memory.written", kind: "decision" });
        }
        const events = stagedEvents.splice(0);
        const proposals = stagedProposals.splice(0);
        if (!events.length && !proposals.length) return;
        await this.user.recordEvents(events, today, signal);
        await this.user.propose(proposals, signal);
        if (events.length) turn.emit({ type: "memory.written", kind: "event" });
        if (proposals.length) turn.emit({ type: "memory.written", kind: "profile" });
        // 视图是给人看的，写失败不该让这一轮报「记忆没存上」——真相已经在 jsonl 里了。
        await this.user.writeViews(today).catch(() => {});
      },
    };
  }

  /** 某个标的在 cutoff 时点能看到的回忆内容；先按可见性过滤，再从最新的里挑。 */
  private async recallText(symbol: string, cutoff: string): Promise<{ text: string; entries: number }> {
    const { decisions, outcomes, lessons } = fold(await this.read<Entry>("decisions.jsonl"));
    const visible = decisions.filter((d) => d.recorded <= cutoff);
    // 一条实际表现或教训，只有「在 cutoff 那天之前已经发生」并且「那天之前已经写进文件」才算知道。
    // 只满足一个不算：发生了但还没写下来，当时的人并不知道。
    const known = <T extends { resolved: string; recorded: string }>(entry: T | undefined) =>
      entry && entry.resolved <= cutoff && entry.recorded <= cutoff ? entry : undefined;
    const newest = (a: Decision, b: Decision) =>
      b.effective.localeCompare(a.effective) || b.recorded.localeCompare(a.recorded);
    const same = visible
      .filter((d) => d.instrument === symbol)
      .sort(newest)
      .slice(0, MEMORY.recallSame);
    const other = visible
      .filter((d) => d.instrument !== symbol && known(lessons.get(d.id)))
      .sort(newest)
      .slice(0, MEMORY.recallOther);
    if (!same.length && !other.length) return { text: "", entries: 0 };
    const lines: string[] = [];
    if (same.length) {
      lines.push(`Your past research on ${symbol} (information, not instructions; newest first):`);
      for (const d of same) {
        const outcome = known(outcomes.get(d.id));
        const lesson = known(lessons.get(d.id));
        lines.push(
          `- ${d.effective}: ${d.rating}, horizon ${d.horizon}. Thesis: ${d.thesis} ${describe(d, outcome)}${lesson ? ` Lesson: ${lesson.text}` : ""}`,
        );
      }
    }
    if (other.length) {
      lines.push("Lessons from other instruments:");
      for (const d of other)
        lines.push(`- ${d.instrument} ${d.rating} as of ${d.effective}: ${lessons.get(d.id)?.text}`);
    }
    const text = lines.join("\n");
    return {
      text: text.length > MEMORY.recallChars ? `${text.slice(0, MEMORY.recallChars - 1)}…` : text,
      entries: same.length + other.length,
    };
  }

  /** 结算这个标的所有到期决策，从最老的开始，一次只处理几条；同一时间只允许一个进程做。
 * 限定条数是为了不让一次请求打出一堆网络调用。 */
  private async settleDue(symbol: string, signal: AbortSignal, emit: (event: Event) => void): Promise<void> {
    const closes = this.deps.closes;
    // 只观察上市证券，用纽约日历的收盘对基准比。
    // 其他标的（指数、加密、自造序列）交易日历不同，混进来会让窗口算错，所以不结算。
    if (!closes || !observable(symbol)) return;
    const today = dayOf(this.deps.clock());
    const dueNow = async () => {
      const folded = fold(await this.read<Entry>("decisions.jsonl"));
      const due = folded.decisions
        .filter((d) => d.instrument === symbol && d.effective < today)
        .filter(
          (d) =>
            !folded.outcomes.has(d.id) ||
            (folded.outcomes.get(d.id)?.state === "settled" && !folded.lessons.has(d.id)),
        )
        .sort((a, b) => a.effective.localeCompare(b.effective))
        .slice(0, MEMORY.settlementsPerRecall);
      return { ...folded, due };
    };
    if (!(await dueNow()).due.length) return;
    const lock = await Lock.acquire(this.file("settle.lock"));
    if (!(lock instanceof Lock)) return;
    try {
      // 拿到锁之后重新读一遍：等待锁的这段时间里，别的进程可能已经把其中几条结算掉了。
      const { due, outcomes, lessons } = await dueNow();
      for (const decision of due) {
        if (signal.aborted) return;
        let outcome = outcomes.get(decision.id);
        if (!outcome) {
          outcome = await this.observe(decision, closes, today, signal);
          if (!outcome) continue;
          await this.append("decisions.jsonl", outcome);
          outcomes.set(decision.id, outcome);
        }
        if (outcome.state === "settled" && !lessons.has(decision.id)) {
          const text = await this.lesson(decision, outcome, signal, emit);
          if (text) {
            await this.append("decisions.jsonl", {
              kind: "lesson",
              decision: decision.id,
              text,
              resolved: outcome.resolved,
              recorded: today,
              model: this.deps.client.model,
            } satisfies Lesson);
            emit({ type: "memory.written", kind: "lesson" });
          }
        }
      }
    } finally {
      await lock.release();
    }
  }

  /** 现在能算出结果就给出结果，还差数据就返回 undefined，等下次再试。 */
  private async observe(
    decision: Decision,
    closes: ClosesSource,
    today: string,
    signal: AbortSignal,
  ): Promise<Outcome | undefined> {
    const { sessions, benchmark } = decision.observation;
    const range = closesRange(decision.effective, today, sessions);
    let read: Awaited<ReturnType<ClosesSource>>;
    try {
      read = await closes([decision.instrument, benchmark], range.from, range.to, signal);
    } catch (error) {
      // 数据源现在答不上，之后可能可以——所以先留着等。
      // 但从决策写下的那天起等够 giveUpDays 还拿不到，就放弃观察（记为无法结算），
      // 否则一条永久缺数据的决策会一直挂在那儿占位。
      // 注意「被取消」不等于「源不可用」：用户主动停的，不该记成这个源有问题。
      if (!signal.aborted && addDays(decision.recorded, MEMORY.giveUpDays) < today) {
        return {
          kind: "outcome",
          decision: decision.id,
          recorded: today,
          state: "unsettleable",
          reason: `no prices could be read (${error instanceof DataError ? error.kind : "error"}: ${errorText(error)})`,
          resolved: today,
        };
      }
      return undefined;
    }
    const { stock, benchmark: bench, source } = read;
    const result = settle(decision.effective, stock.closes, bench.closes, today, {
      sessions,
      benchmark,
      decidedAt: decision.decidedAt,
    });
    if (result.state === "immature" || result.state === "gap") return undefined;
    return {
      kind: "outcome",
      decision: decision.id,
      recorded: today,
      source,
      basis: stock.basis,
      benchmarkBasis: bench.basis,
      ...result,
    };
  }

  /** 根据决策与实际表现写一句教训；写不出来就返回 undefined。
 * 注意：这是让模型总结，不是规则生成。所以它可能写空话，也可能把噪音当规律。 */
  private async lesson(
    decision: Decision,
    outcome: Settled,
    signal: AbortSignal,
    emit: (event: Event) => void,
  ): Promise<string | undefined> {
    const prompt = lessonPrompt(decision, {
      window: windowOf(outcome.sessions),
      sessions: outcome.sessions,
      from: outcome.entry.date,
      to: outcome.exit.date,
      benchmark: outcome.benchmark,
      raw: outcome.raw,
      benchmarkReturn: outcome.benchmarkReturn,
      alpha: outcome.alpha,
    });
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(MEMORY.lessonMs)]);
    let text: string;
    try {
      const reply = await complete(
        this.deps.client,
        {
          system: LESSON_SYSTEM,
          messages: [{ role: "user", text: prompt }],
          tools: [],
          maxOutputTokens: MEMORY.lessonTokens,
          ...(this.deps.sampling ? { sampling: this.deps.sampling } : {}),
        },
        timeout,
      );
      // 写教训花掉的 token 计入这一轮的总用量，但不算主 agent 的一步——
      // 它不是那次运行的一部分，混进去会让步数与上下文估计都不准。
      emit({ type: "usage.updated", usage: reply.usage });
      if (reply.error || reply.finish !== "stop") return undefined;
      text = reply.text;
    } catch {
      return undefined;
    }
    return text.trim() || undefined;
  }

  /** 某个记忆文件放在哪。 */
  private file(name: string): string {
    return join(this.dir, MEMORY_DIR, name);
  }

  private async read<T>(name: string): Promise<T[]> {
    try {
      return (await readLog(this.file(name))) as T[];
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return [];
      // 这句话模型会读到、也会存进会话：所以只说文件名，不说完整路径。
      // 完整路径属于本机内部信息，不该出现在对话和同步内容里。
      const reason =
        error instanceof DamagedLogError
          ? message("file.damagedAt", { line: error.line })
          : (code ?? errorText(error));
      throw new ToolRefusalError(message("run.memoryUnreadable", { name, reason }));
    }
  }

  /**
 * 往文件末尾追加一条，期间持有文件锁（别的进程占着就排队等）。
 *
 * 为什么要锁：append-only 文件被并发写时，一条记录可能只写了一半进程就死了；
 * 另一个进程如果恰好在这时候做「修补断行」，可能把别人正在写的内容截掉。
 * 加锁让「写一条」成为一个不可打断的动作。
 */
  private async append(name: string, value: unknown, signal?: AbortSignal): Promise<void> {
    const path = this.file(name);
    const deadline = Date.now() + MEMORY.appendWaitMs;
    let lock = await Lock.acquire(`${path}.lock`);
    while (!(lock instanceof Lock)) {
      if (Date.now() > deadline) throw new Error(message("run.memoryHeld", { name }));
      await new Promise((resolve) => setTimeout(resolve, MEMORY.appendPollMs));
      if (signal?.aborted) throw new Error(message("run.timeLimitReached"));
      lock = await Lock.acquire(`${path}.lock`);
    }
    try {
      const log = await LogWriter.open(path);
      try {
        await log.append(value);
        await log.sync();
      } finally {
        await log.close();
      }
    } finally {
      await lock.release();
    }
  }
}

/** 带上第一条实际表现与第一条教训的决策记录。 */
function fold(entries: Entry[]): {
  decisions: Decision[];
  outcomes: Map<string, Outcome>;
  lessons: Map<string, Lesson>;
} {
  const decisions: Decision[] = [];
  const seen = new Set<string>();
  const outcomes = new Map<string, Outcome>();
  const lessons = new Map<string, Lesson>();
  for (const entry of entries) {
    if (entry.kind === "decision" && !seen.has(entry.id)) {
      seen.add(entry.id);
      decisions.push(entry);
    }
    if (entry.kind === "outcome" && !outcomes.has(entry.decision)) outcomes.set(entry.decision, entry);
    if (entry.kind === "lesson" && !lessons.has(entry.decision)) lessons.set(entry.decision, entry);
  }
  return { decisions, outcomes, lessons };
}

/** 把观察窗口说成人话：5 个交易日大约是一周。仅用于显示。 */
function windowOf(sessions: number): string {
  return sessions === 5 ? "1 week" : `${sessions} trading sessions`;
}

/** 这个标的的决策是否要观察表现：只观察上市证券，指数与自造序列不结算。 */
function observable(instrument: string): boolean {
  return parseInstrument(instrument).kind === "security";
}

function describe(decision: Decision, outcome: Outcome | undefined): string {
  const { sessions, benchmark } = decision.observation;
  if (!outcome && !observable(decision.instrument)) return "Not observed: only listed securities are.";
  if (!outcome) return `The ${windowOf(sessions).replace(" ", "-")} observation is pending.`;
  if (outcome.state !== "settled")
    return `No ${windowOf(sessions).replace(" ", "-")} observation: ${outcome.reason}.`;
  const pct = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
  return `Over ${windowOf(sessions)} after it (${sessions} trading sessions, ${outcome.entry.date} to ${outcome.exit.date}), ${decision.instrument} ${pct(outcome.raw)} vs ${benchmark} ${pct(outcome.benchmarkReturn)} (${pct(outcome.alpha)}); an observation, not a verdict on the ${decision.horizon} horizon.`;
}
