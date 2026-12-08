// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 全系统共享的工程阈值，集中在这一个文件。
 *
 * ── 为什么要集中，而不是各模块自己定义 ──
 * 1. 调参时不用满仓库搜魔数。
 * 2. 有些值被多处引用（比如结果字符预算同时影响工具输出和上下文估算），
 *    各写一份必然漂移。
 * 3. 面试或交接时，这一个文件就是「系统的物理参数表」。
 *
 * ── 什么放这里，什么不放 ──
 * 放这里：跨模块共享的工程约束。
 * 不放这里：
 *   · 用户可调的限额（走 config/limits.ts 解析后传进来，比如问题最多几步）。
 *   · 只有某个模块自己用的常量（历史保留多少条、终端显示多少行）。
 *   · 「算什么」和「怎么显示」的定义（统计窗口、观察期、格式、布局）——
 *     那些属于业务定义，跟着各自的模块走。
 *
 * ── 一个容易误解的点 ──
 * 这里的数字不是「产品需求」，而是「工程上的安全边界」。
 * 比如 resultChars 不是「用户想要这么长的结果」，而是「再长就会把上下文挤爆」。
 * 所以它们不暴露给用户，也不该出现在配置文件里。
 */
/**
 * 各个外部请求的超时。
 *
 * 每个值都不一样，原因各不相同：
 * - tauric 30 秒：财报和公文接口本身较慢。
 * - yahoo 30 秒：包含 cookie 握手 + 响应体读取，不只是首字节。
 * - modelProbe 5 秒：只是问一次模型列表，很快。
 * - updateCheck 3 秒：检查新版本是后台任务，不许拖慢启动。
 * - updateDownload 10 分钟：下载一个可执行文件。
 */
export const REQUEST_MS = {
  tauric: 30_000,
  polymarket: 10_000,
  /** Yahoo, every request including its cookie set-up and the answer's body. */
  yahoo: 30_000,
  /** The model server's model list, asked once for the context window. */
  modelProbe: 5_000,
  /** OpenAI's sign-in endpoints. */
  signIn: 30_000,
  /** The check for a newer release, made in the background. */
  updateCheck: 3_000,
  /** `tradingagents update`: reading the listing and downloading the release, and the new file's first start. */
  updateDownload: 600_000,
  updateStart: 30_000,
  /** A Bun runtime package downloaded to build a release. */
  runtimeDownload: 300_000,
} as const;

/** Bytes of one answer read from Tauric or Polymarket; a longer answer is the source being unavailable. */
export const ANSWER_BYTES = 16_777_216;

/**
 * 模型步与输出相关的边界。
 *
 * 几个数字的取舍值得说明：
 * - stepOutputTokens 32768：思考型模型的第一步里，推理会吃掉大部分额度，
 *   给太小会导致「想完了没地方写答案」。
 * - defaultOutputTokens 8192：估上下文占用时的默认输出假设，宁可估大。
 * - finalGraceMs 120 秒：触顶后留给最终答案的时间。太短答案写不完，
 *   太长则用户等得难受。两分钟是「足够写一份分析、又不至于让人以为卡死」的折中。
 * - fallbackContextWindow 32768：服务端不报窗口时用的假设值。故意取小的，
 *   因为估大了会被服务商拒，估小了只是多裁一点。
 * - stallMs 10 分钟：完全收不到任何数据才算卡死。设得很宽松，
 *   因为长思考的模型可能几十秒不吐字，那不算卡。
 */
export const MODEL = {
  /** Waits before retrying a step that failed before anything of it arrived. */
  retryMs: [1_000, 2_000],
  /** Output a main agent or sub-agent step may write: reasoning comes first, and the answer must still fit. */
  stepOutputTokens: 32_768,
  /** Output assumed for a step whose spec sets no limit, when fitting it into the context window. */
  defaultOutputTokens: 8_192,
  /** Output the final answer step may write once a cap is reached. */
  finalOutputTokens: 16_384,
  /** Time the final answer step may take once a time limit is reached. */
  finalGraceMs: 120_000,
  /** Steps a run may take once a cap is reached: the books kept, then the answer; the last may not call tools. */
  finalSteps: 5,
  /** The context window assumed when the server does not report one. */
  fallbackContextWindow: 32_768,
  /** A request the model sends nothing on for this long has stalled (any stream activity counts). */
  stallMs: 600_000,
} as const;

/**
 * 工具调用相关的边界。
 *
 * 挑几个说明为什么要这么定：
 * - atOnce 4：一步内并行执行的调用数。再高会打爆数据源的限频。
 * - perStep 16：一步最多允许多少个调用。模型偶尔会一口气列二十个，
 *   超过就答「没执行，再问一次你要什么」，防止一轮把预算烧光。
 * - turnDataCalls 6：整轮所有 run 共享的数据请求并发数。这是「委派不能放大
 *   对数据源压力」的具体落点。
 * - resultChars 12000：单条结果给模型的字符上限。超出会截断并指向 evidence。
 *   为什么不是更大：一条结果吃掉两万字符，两条就把窗口占了一大半。
 * - briefChars 4000：给子 agent 的 brief 上限。brief 是子 agent 知道的一切，
 *   写太短它不知道要干什么，写太长主 agent 会把整个上下文抄过去。
 * - subagentsStopMs 10000：一轮结束时等子 agent 停下的时间。给十秒让它优雅收尾，
 *   超时就不再等。
 */
export const CALLS = {
  /** Calls of one step run at most this many at once, and a step may ask for at most so many. */
  atOnce: 4,
  perStep: 16,
  /** Data calls at once across a turn's runs, the main agent's and its sub-agents' together. */
  turnDataCalls: 6,
  /** Characters of a tool's result the model reads; tools write within the text budget. */
  resultChars: 12_000,
  /** Intraday bars one price_history page asks for: the most the source serves at once. */
  intradayBars: 100,
  /** Days of daily bars, both ends counted, one Tauric request serves at most; a longer window is read in pieces. */
  dailyWindowDays: 366,
  /** Pages of 25 companies a sector screen reads at most: 500 companies, the largest sector. */
  screenPages: 20,
  textChars: 10_000,
  /** Characters of a brief to a sub-agent. */
  briefChars: 4_000,
  /** The most an agent's title (what its row shows) may hold. */
  agentTitleChars: 60,
  /** Recorded results one brief may hand on whole. */
  briefRecords: 8,
  /** How long the end of a turn waits for its sub-agents to stop once cancelled. */
  subagentsStopMs: 10_000,
  /** Markets of one event a prediction-market answer lists at most; results of one search page. */
  marketsPerEvent: 3,
  marketSearchPage: 20,
  /** Characters of one long field (a profile's description) shown, and kept free beside a filing's text. */
  longFieldChars: 1_500,
  sectionHeadroomChars: 1_500,
  /** Candidates named for an ambiguous symbol, and series offered for a name that is not certain. */
  symbolCandidates: 10,
  seriesCandidates: 5,
  /** Instruments a search names, and a currency pair's reference rates read at once (publication days). */
  instrumentMatches: 10,
  referenceRates: 100,
} as const;

/**
 * 把对话塞进上下文窗口时用的参数。
 *
 * 最值得理解的是那两个「字符每 token」：
 * - charsPerToken 2：估算「新增内容」时用。行情表和数字在 tokenizer 里切得碎，
 *   按 2 估是保守的（宁可高估用量）。
 * - savedCharsPerToken 4：估算「腾掉内容省了多少」时用。按 4 估意味着
 *   假设原文是普通文本，省的更少——避免过度裁剪。
 *   两个方向都往保守走，这是一个刻意的不对称。
 *
 * minElidedChars 400：短于这个长度的结果不值得腾——切了省不下空间，
 * 反而多一句占位废话。
 *
 * retryWindowShare 0.8：服务商说「太长了」之后，重试时按窗口的八成估。
 * 为什么打折：说明我们之前的估算偏乐观，直接砍掉两成留余量。
 */
export const CONTEXT = {
  /** Characters per token when estimating a request before the model has measured one. */
  charsPerToken: 2,
  /**
   * Characters per token when counting what eliding saved from a measured request: as many as prose
   * takes, so the saving is never overstated.
   */
  savedCharsPerToken: 4,
  /** Tokens kept free beside the request and its output. */
  marginTokens: 2_048,
  /** A result shorter than this is not worth setting aside. */
  minElidedChars: 400,
  /** Compaction: the summary's output, the time it may take, and the characters of a call's arguments shown. */
  summaryTokens: 8_192,
  summaryMs: 120_000,
  argumentChars: 300,
  /** Characters kept free beside a compaction's transcript, and cut beyond a text's excess when shortening it. */
  transcriptSlackChars: 64,
  shortenSlackChars: 100,
  /** After the server says a request was too long, the share of the window the retry assumes. */
  retryWindowShare: 0.8,
} as const;

/**
 * 记忆系统（笔记、决策、结算、召回）的参数。
 *
 * giveUpDays 45 / gapPatienceDays 30 这两个「放弃期限」值得说明：
 * 一条决策记录之后，如果价格一直取不到，不能无限期挂着待结算——会让统计永远不完整。
 * 但也不能立刻放弃，因为数据源可能只是暂时抽风。所以给一个宽限期。
 * 45 天是「从写下决策算起」，30 天是「从退出交易日算起」，两者对应不同的卡住场景。
 */
export const MEMORY = {
  noteChars: 300,
  /** A recorded decision's fields. */
  instrumentChars: 20,
  horizonChars: 60,
  thesisChars: 1_200,
  notesInContext: 40,
  notesContextChars: 4_000,
  recallSame: 5,
  recallOther: 3,
  recallChars: 6_000,
  settlementsPerRecall: 3,
  lessonTokens: 1_024,
  lessonMs: 60_000,
  /** Days after a decision that unreadable prices are retried before the observation is given up. */
  giveUpDays: 45,
  /** Days after the exit session that a gap in the prices is waited for before the settlement is given up. */
  gapPatienceDays: 30,
  appendWaitMs: 10_000,
  /** How often a held memory file is tried again while waiting for it. */
  appendPollMs: 50,
} as const;

/** Copying sessions to Tauric. */
export const SYNC = {
  /** Bytes sent in one append; a single line larger than this stops sync for the session. */
  chunkBytes: 1_000_000,
  retryMs: [2_000, 10_000, 60_000],
  drainMs: 10_000,
  /** After cancelling, how long a close waits for the work to stop before it lets go. */
  stopWaitMs: 5_000,
  /** Pages of 100 read to list the account's sessions; the newest of those are shown. */
  listedPages: 5,
} as const;

/** Recorded tool results (evidence) and how a session keeps them. */
export const EVIDENCE = {
  /** A record's payload above this many bytes of JSON stays on this computer: its record and preview sync. */
  recordBytes: 1_048_576,
  /** Payload bytes a session syncs; records past it stay on this computer too. */
  sessionBytes: 16 * 1_048_576,
  /** The longest line a record is written as: a payload that does not fit is split across lines. */
  lineBytes: SYNC.chunkBytes - 4_096,
  /** The preview kept with a record, from its rendered text. */
  previewChars: 600,
} as const;

/** ChatGPT sign-in. */
export const SIGN_IN = {
  /** Renew when the access token has less than this left (seconds). */
  refreshMarginSeconds: 300,
  /** After OpenAI could not renew, the wait before trying again (seconds). */
  retryAfterSeconds: 60,
  /** Time to wait for another process renewing the same sign-in. */
  lockWaitMs: 30_000,
  /** Time a person has to finish signing in in the browser. */
  browserMs: 600_000,
  /** The life assumed for an access token whose answer gives none, and the clock difference allowed (seconds). */
  assumedTokenSeconds: 3_600,
  clockLeewaySeconds: 5,
  /** How often the sign-in's lock is tried again while another process holds it. */
  lockPollMs: 100,
  /** Time the browser's last answer has to be written before the sign-in's connections are closed. */
  callbackCloseMs: 1_000,
} as const;

/**
 * Keys: the fewest characters a stored key has, and the fewest a secret has to be scrubbed from text
 * (lower, as a caller outside the settings may pass a shorter one).
 */
export const KEYS = { minChars: 8, scrubMinChars: 4 } as const;

/**
 * Evals: the judge's answer budget, and how much of a turn's tool results it reads: each result whole, as the
 * model read it (a figure it cannot see, it would call unsupported), all of them shared within a total that
 * holds a full analysis (about 150k tokens).
 */
export const EVALS = {
  judgeOutputTokens: 8_192,
  judgeResultChars: CALLS.resultChars,
  judgeResultsChars: 600_000,
} as const;

/** A skill's bundled file is read when it is text of at most this many bytes. */
export const SKILL_FILE_BYTES = 262_144;

/** Agent files: the steps an agent may take when its file says none, and the most it may say. */
export const AGENT_FILE_STEPS = { default: 15, max: 30 } as const;

/** The check for a newer release: at most once a day, with a bounded answer. */
export const UPDATES = {
  checkEveryMs: 86_400_000,
  /** The latest release's description. */
  answerBytes: 1_048_576,
  /** The most `tradingagents update` downloads: the executable, and SHA256SUMS. */
  executableBytes: 536_870_912,
  sumsBytes: 65_536,
} as const;

/** The interactive app: how long a stopping turn has before a further Ctrl+C leaves without it. */
export const APP = {
  leaveGraceMs: 2_000,
  /** How long after a setup step ends a paste is dropped: the rest of one that began with its Enter. */
  pasteQuietMs: 250,
  /** How often the spinner moves (and running rows' times are redrawn). */
  spinnerMs: 80,
  /** The most one clipboard write through the terminal (OSC 52) carries, encoded, as terminals cap it. */
  clipboardTerminalBytes: 100_000,
  /** How long the platform's clipboard tool has to take the text. */
  clipboardToolMs: 2_000,
} as const;

/** Sessions: how many are listed, and the turns of a resumed one shown again. */
export const SESSIONS = {
  listed: 50,
  replayTurns: 20,
  /** Bytes read of a session file to list it without reading it all. */
  headBytes: 8_192,
} as const;

// User-facing limits ---------------------------------------------------------------------------

/**
 * What a question and its agents may use. Nothing but the step guards is set by default: a question
 * runs until it is answered or the person stops it. Settings (config.json `limits`, then `--limit`
 * flags) override field by field.
 */
export type Limits = {
  /** The whole question: the main agent's steps, and the turn's tokens and time (sub-agents included). */
  question: { steps: number; tokens?: number; timeMs?: number };
  /** Per agent, by name: its steps (its file's by default), tokens and time. */
  agents: Record<string, { steps?: number; tokens?: number; timeMs?: number }>;
  /** Sub-agent runs one question may start; unlimited unless set. */
  subagentsPerQuestion?: number;
  /** Output one request may write, and the final answer after a cap: guards against a model that loops. */
  output: { stepTokens: number; finalTokens: number };
  /** How long a model request may send nothing before it counts as stalled. */
  modelStallMs: number;
};

export const DEFAULT_LIMITS: Limits = {
  question: { steps: 30 },
  agents: {},
  output: { stepTokens: MODEL.stepOutputTokens, finalTokens: MODEL.finalOutputTokens },
  modelStallMs: MODEL.stallMs,
};

/** An agent's name, as agent files write it. */
export const AGENT_NAME_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;

/** Of a question's time limit, what is kept for its final answer: the grace period, or a quarter of it. */
export function questionReserve(limits: Limits): number {
  return Math.floor(Math.min(MODEL.finalGraceMs, (limits.question.timeMs ?? 0) / 4));
}

/** Sector screens: a fiscal year this far from the sector's usual end is marked; years of lengths further apart are not compared. */
export const SCREEN = { offCalendarDays: 183, lengthDays: 30 } as const;

/** Portfolio tools: the most holdings one call takes, and how far weights may sum from 1 before a note says so. */
export const PORTFOLIO = {
  holdings: 20,
  weightSumTolerance: 1e-9,
  /** A portfolio variance at or below this fraction of its holdings' own (weighted) variances is 0. */
  varianceTolerance: 1e-12,
  /** Efficient-frontier points one optimization gives at most. */
  frontierPoints: 10,
} as const;

/**
 * The portfolio optimizer's iterations: an active-set solve stops when no held weight's multiplier is
 * wrong by more than the tolerance (relative), or at its cap; risk parity stops when no weight moves by
 * more than the tolerance; a one-dimensional search (golden section, bisection, doubling) takes at most
 * a fixed number of steps. The frontier's high end is reached when its return is within the end
 * tolerance of the spread of mean returns. Risk parity's shares of variance are equal within the share
 * tolerance.
 */
export const OPTIMIZER = {
  activeSetIterations: 1_000,
  riskParitySweeps: 10_000,
  tolerance: 1e-13,
  searchSteps: 60,
  endTolerance: 1e-10,
  shareTolerance: 1e-8,
} as const;

/**
 * The indicators tool: indicators one call computes and the longest period it takes; per line, the
 * crossings of each kind and the last values its result lists (the rest is in its data).
 */
export const INDICATORS = { perCall: 6, maxPeriod: 250, events: 10, tail: 10 } as const;
