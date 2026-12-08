// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 结算一条已记录的决策：看标的与基准在决策后若干个交易日里各走了多少。
 *
 * ── 为什么观察期是固定几个交易日，而不是决策自己的期限 ──
 * 这是一个已知的短板：判断期限是 3/6 个月，但这里只看头几个交易日。
 * 5 天的涨跌和 3 个月的判断本来就不是一回事，用它来写教训，会对错一起记进经验库。
 * 改法是按 horizon 换算交易日（3 个月约 63 个），见改造清单第二项。
 *
 * ── 口径细节 ──
 * 交易日以基准的日历为准；入场是决策之后第一个交易日收盘，出场是再往后 N 个交易日；
 * 只认「最终收盘」（服务商明说不会再修订的那种），没收盘的日子在日历里留空占位，
 * 这样窗口不会被缺数据挤短。
 */
import { addDays, daysBetween, msOf } from "../contracts/index.js";
import { MEMORY } from "../contracts/limits.js";

/**
 * 决策之后观察几个交易日。这个数字会写进每条决策里（stamped），
 * 所以以后改这个常量，不会改变历史决策的解读——老决策仍按当时的窗口算。
 */
export const OBSERVATION_SESSIONS = 5;
/** 美国标的的决策拿谁作基准。用基准而不是绝对涨跌，是为了剔除「大盘整体涨了」这种假超额。 */
export const BENCHMARK = "SPY";

/**
 * 一个交易日的收盘。final 表示服务商确认这个值不会再修订。
 * 服务商列出的某个交易日如果没有收盘，用 close: null 占住位置，不能跳过——
 * 跳过会让日历变短，窗口往后挪。
 */
export type Close = { date: string; close: number | null; final: boolean };

/** 一个标的在两个日期之间（含两端）的每日收盘，从旧到新，附带它的价格基准（复权与否）。 */
type Closes = { closes: Close[]; basis: string };

/**
 * 一个窗口内，标的与基准的每日收盘，两者必须来自同一个源——
 * 混合数据源做比较，等于拿两个口径的价差当超额收益，结论不可信。
 * 同时带上源的名称，供事后追溯。
 */
export type ClosesSource = (
  symbols: readonly [string, string],
  from: string,
  to: string,
  signal?: AbortSignal,
) => Promise<{ stock: Closes; benchmark: Closes; source: string }>;

export type Settled = {
  state: "settled";
  sessions: number;
  benchmark: string;
  entry: { date: string; close: number; benchmark: number };
  exit: { date: string; close: number; benchmark: number };
  /** 窗口内的收益率（小数形式）：标的的、基准的、以及两者的差（超额）。 */
  raw: number;
  benchmarkReturn: number;
  alpha: number;
  /** 出场那一个交易日：从这一刻起，这次决策的结果算是知道了。 */
  resolved: string;
};

type Unsettled =
  | { state: "immature"; reason: string }
  | { state: "gap"; reason: string }
  | { state: "unsettleable"; reason: string; resolved: string };

/**
 * 一条决策的结算结果。
 *
 * 几个时点为什么这样定：入场取决策之后的第一个收盘，因为决策做出来时当天的收盘可能已经过了；
 * 判定用纽约日历，因为美股按那个时区收盘；如果入场到出场之间缺交易日，
 * 从出场日开始往后等够天数，而不是把缺失的日子算进去。
 */
export function settle(
  effective: string,
  stock: readonly Close[],
  benchmark: readonly Close[],
  today: string,
  {
    sessions = OBSERVATION_SESSIONS,
    benchmark: benchmarkSymbol = BENCHMARK,
    decidedAt,
  }: { sessions?: number; benchmark?: string; decidedAt: string },
): Settled | Unsettled {
  const after = msOf(decidedAt);
  const calendar = benchmark
    .filter((bar) => closeOf(bar.date) > after)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (calendar.length < sessions + 1) {
    return {
      state: "immature",
      reason: `fewer than ${sessions + 1} sessions have traded since ${effective}`,
    };
  }
  const window = calendar.slice(0, sessions + 1);
  const exitDate = (window.at(-1) as Close).date;
  const priced = (bar: Close | undefined): bar is Close & { close: number } =>
    bar !== undefined && bar.close !== null && bar.close > 0;
  const byDate = new Map(stock.map((bar) => [bar.date, bar]));
  // 标的或基准任一缺收盘，就算这个交易日有缺口：先等，等够时间还补不上就放弃结算。
  // 注意判断依据是「有没有有效的收盘价」，不看服务商标的什么状态——状态常和实际数据不一致。
  // 已经有收盘但可能还会修订的，也归入等待，不拿可能变的数据去结算。
  const missing = window.filter((bar) => !priced(bar) || !priced(byDate.get(bar.date)));
  if (missing.length) {
    const reason = `no close for ${missing.map((bar) => bar.date).join(", ")}`;
    return daysBetween(exitDate, today) > MEMORY.gapPatienceDays
      ? { state: "unsettleable", reason, resolved: today }
      : { state: "gap", reason };
  }
  if (window.some((bar) => !bar.final || !byDate.get(bar.date)?.final)) {
    return { state: "immature", reason: "closes in the window are not final yet" };
  }
  const first = window[0] as Close & { close: number };
  const last = window.at(-1) as Close & { close: number };
  const entry = byDate.get(first.date) as Close & { close: number };
  const exit = byDate.get(last.date) as Close & { close: number };
  const raw = exit.close / entry.close - 1;
  const benchmarkReturn = last.close / first.close - 1;
  return {
    state: "settled",
    sessions,
    benchmark: benchmarkSymbol,
    entry: { date: first.date, close: entry.close, benchmark: first.close },
    exit: { date: last.date, close: exit.close, benchmark: last.close },
    raw,
    benchmarkReturn,
    alpha: raw - benchmarkReturn,
    resolved: last.date,
  };
}

/** 结算需要取哪一段收盘：从决策当天起，够窗口用就行。别多取，取多了浪费调用也浪费带宽。 */
export function closesRange(
  effective: string,
  today: string,
  sessions = OBSERVATION_SESSIONS,
): { from: string; to: string } {
  // 换算法：N 个交易日最多跨越约 7/5 × N 个自然日（一周 5 个交易日占 7 天），
  // 再留 10 天余量吸收节假日。取多了只是多一次请求，取少了会导致结算窗口不够。
  const to = addDays(effective, Math.ceil(((sessions + 1) * 7) / 5) + 10);
  return { from: effective, to: to < today ? to : today };
}

/**
 * 美股常规交易在什么时刻结束（毫秒时间戳）。默认纽约 16:00。
 * 半日市的例外要单独处理：感恩节次日、7 月 3 日、12 月 24 日（遇周末则提前）。
 * 为什么关心这个：判断「某个收盘是不是当天最终的」时，得知道那一刻市场是否已经收市。
 */
function closeOf(date: string): number {
  const winter = Date.parse(`${date}T21:00:00Z`);
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    hourCycle: "h23",
  }).format(winter);
  // 冬令时纽约 16:00 收盘等于 21:00 UTC；夏令时顺推一小时，所以要把算出来的时刻减一小时。
  // 这里先按冬令时算出小时数，如果得到的是 17 点，说明落进了夏令时，减回去。
  const close = hour === "16" ? winter : winter - 3_600_000;
  return closesEarly(date) ? close - 3 * 3_600_000 : close;
}

function closesEarly(date: string): boolean {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  if ((month === 7 && day === 3) || (month === 12 && day === 24)) return true;
  if (month !== 11) return false;
  // 感恩节是 11 月第四个周四，次日（黑色星期五）只交易半天。
  // 先算 11 月 1 日是周几，推出第一个周四的日期，再加 22 天就是第四个周四。
  const firstThursday = 1 + ((4 - new Date(Date.UTC(year, 10, 1)).getUTCDay() + 7) % 7);
  return day === firstThursday + 22;
}
