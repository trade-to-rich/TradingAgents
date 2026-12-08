// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 日线技术指标：每个交易日一个值，与 K 线逐个对齐；再描述它在某个窗口里怎么走的——
 * 最新值、起止值、区间及其日期、最小二乘斜率的方向、以及交叉发生的日期。
 *
 * ── 口径分歧时一律跟 TA-Lib ──
 * 技术指标的公开定义常常留有余地：指数平滑从哪个点开始、均方根用哪个偏差口径，
 * 不同软件会给出不同的数。这里统一采用 TA-Lib 的惯例，所以结果和 TA-Lib 的函数对得上，
 * 每个指标的定义里也写明了具体取了哪一种。
 * 为什么重要：同一只股票在 TradingView 和通达信上 MACD 不一样，用户会认为其中一个算错了。
 *
 * ── 两种情况下返回 null ──
 * 1. 样本还没攒够（指标的预热期）。
 * 2. 公式在该点无定义（比如区间为零导致除零）。
 * 留 null 而不填 0：0 是「指标值等于零」，null 才是「这里没有指标」。
 */

/** 支持的指标清单，按工具对外使用的名字排列。 */
export const INDICATOR_NAMES = [
  "sma",
  "ema",
  "rsi",
  "macd",
  "bollinger",
  "atr",
  "adx",
  "stochastic",
  "roc",
] as const;
type IndicatorName = (typeof INDICATOR_NAMES)[number];

/** 每个指标接受的周期参数（按顺序）及其默认值。 */
export const PERIODS: { readonly [N in IndicatorName]: { names: string; defaults: readonly number[] } } = {
  sma: { names: "1 or 2 lengths (a fast and a slow line)", defaults: [50, 200] },
  ema: { names: "1 or 2 lengths (a fast and a slow line)", defaults: [20] },
  rsi: { names: "length", defaults: [14] },
  macd: { names: "fast, slow and signal lengths", defaults: [12, 26, 9] },
  bollinger: { names: "length (bands 2 standard deviations wide)", defaults: [20] },
  atr: { names: "length", defaults: [14] },
  adx: { names: "length", defaults: [14] },
  stochastic: { names: "%K length and smoothing", defaults: [14, 3] },
  roc: { names: "sessions", defaults: [20] },
};

/** 日线，从旧到新：每个交易日都有收盘，数据源有的话还带最高与最低。 */
export type Bars = {
  dates: readonly string[];
  highs: readonly (number | null)[];
  lows: readonly (number | null)[];
  closes: readonly number[];
};
/** 每个交易日都有最高与最低的日线——区间类指标（布林带、随机指标、ATR、ADX）必须有这两个价。 */
type Ranged = Omit<Bars, "highs" | "lows"> & { highs: readonly number[]; lows: readonly number[] };

/** 每个交易日一个值，没有值的位置是 null（不是 0）。 */
export type Values = (number | null)[];

// 均线 ---------------------------------------------------------------------------------------------

/** 简单移动平均：最近 n 个值的均值，从第 n 个值开始才有结果。 */
function sma(values: readonly number[], n: number): Values {
  const out: Values = values.map(() => null);
  let total = 0;
  values.forEach((value, i) => {
    total += value;
    if (i >= n) total -= values[i - n] as number;
    if (i >= n - 1) out[i] = total / n;
  });
  return out;
}

/**
 * 指数移动平均，平滑系数 alpha = 2/(n+1)。
 *
 * 起始值（seed）用「到 seedEnd 为止那 n 个值的简单均值」，默认 seedEnd 就是第 n 个值，
 * 所以第一个 EMA 值恰好落在第 n 个位置上。这是 TA-Lib 的种子算法。
 *
 * 为什么种子方式值得单说：不同软件用不同的起点（有的直接取第一个价，有的先用 SMA 预热），
 * 造成同一条 EMA 在前几十个点上数值不同。统一到 TA-Lib 才能和常用软件对上。
 */
function ema(values: readonly number[], n: number, seedEnd = n - 1): Values {
  return smoothed(values, n, 2 / (n + 1), seedEnd);
}

/** 从某个种子开始、按 alpha 平滑的序列；种子取「到 seedEnd 为止那 n 个值的简单均值」。 */
function smoothed(values: readonly number[], n: number, alpha: number, seedEnd: number): Values {
  const out: Values = values.map(() => null);
  if (seedEnd >= values.length || seedEnd < n - 1) return out;
  let level = 0;
  for (let i = seedEnd - n + 1; i <= seedEnd; i++) level += values[i] as number;
  level /= n;
  out[seedEnd] = level;
  for (let i = seedEnd + 1; i < values.length; i++) {
    level = ((values[i] as number) - level) * alpha + level;
    out[i] = level;
  }
  return out;
}

// 动量 ---------------------------------------------------------------------------------------------

/**
 * 相对强弱指标 RSI（Wilder，1978，《New Concepts in Technical Trading Systems》）：
 * 100 × 平均涨幅 ÷（平均涨幅 + 平均跌幅），其中涨跌取相邻收盘之间的变化。
 *
 * 平滑规则（Wilder 平滑，与 TA-Lib 一致）：
 * - 初始值取前 n 个变化的算术平均。
 * - 之后用 alpha = 1/n 递推（不是普通的 EMA 的 2/(n+1)）。
 * - 第一个 RSI 值出现在第 n 个变化之后。
 *
 * 注意 Wilder 平滑比常规 EMA 更「钝」：它对新数据反应慢，这是它设计上的取向，不是实现差异。
 */
function rsi(closes: readonly number[], n: number): Values {
  const out: Values = closes.map(() => null);
  if (closes.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    if (change < 0) loss -= change;
    else gain += change;
  }
  gain /= n;
  loss /= n;
  out[n] = strength(gain, loss);
  for (let i = n + 1; i < closes.length; i++) {
    const change = (closes[i] as number) - (closes[i - 1] as number);
    gain *= n - 1;
    loss *= n - 1;
    if (change < 0) loss -= change;
    else gain += change;
    gain /= n;
    loss /= n;
    out[i] = strength(gain, loss);
  }
  return out;
}

/** 由平均涨幅与平均跌幅算 RSI；价格完全不动时无定义（分母为零），返回 undefined。 */
const strength = (gain: number, loss: number) => (gain + loss === 0 ? null : (100 * gain) / (gain + loss));

/**
 * MACD（Appel，1979）：快线 EMA 减慢线 EMA 得到 MACD 线，信号线是 MACD 线的 EMA，
 * 柱状图是 MACD 线减信号线。
 *
 * 对齐 TA-Lib 的两处细节：
 * 1. 两条 EMA 都从慢线的第一个可用点开始——快线在那个点用「它前面 n 个收盘的均值」作种子。
 *    这样快慢两条线的起点一致，差出来的 MACD 才有意义。
 * 2. 信号线用 MACD 线最初那几个值的均值作种子。
 */
function macd(
  closes: readonly number[],
  fast: number,
  slow: number,
  signal: number,
): { line: Values; signal: Values; histogram: Values } {
  const first = slow - 1;
  const slowLine = ema(closes, slow);
  const fastLine = ema(closes, fast, first);
  const line: Values = closes.map((_, i) =>
    i >= first ? (fastLine[i] as number) - (slowLine[i] as number) : null,
  );
  const signalLine: Values = [
    ...line.slice(0, first).map(() => null),
    ...ema(line.slice(first) as number[], signal),
  ];
  const histogram = line.map((value, i) => {
    const level = signalLine[i];
    return value === null || level === null || level === undefined ? null : value - level;
  });
  return { line, signal: signalLine, histogram };
}

/**
 * 变动率 ROC：收盘相对 n 个交易日前的百分比变化，100 ×（收盘 ÷ n 日前收盘 − 1），与 TA-Lib 同名函数一致。
 */
function roc(closes: readonly number[], n: number): Values {
  return closes.map((close, i) => {
    const before = closes[i - n];
    return i >= n && before !== undefined && before > 0 ? (close / before - 1) * 100 : null;
  });
}

/**
 * 慢速随机指标（Lane）：
 * - %K 表示收盘在过去 n 日高低区间里的相对位置（最低处为 0，最高处为 100），
 *   再用 `smooth` 个值的简单均值平滑一次。
 * - %D 是 %K 的 `smooth` 个值的简单均值。
 *
 * 口径与 TA-Lib 的 STOCH 一致（都用简单均值，不用指数平滑）。
 * 区间为零时无定义——区间为零意味着 n 日价格完全不动，此时「处在区间什么位置」没有意义。
 */
function stochastic(bars: Ranged, n: number, smooth: number): { k: Values; d: Values } {
  const { highs, lows, closes } = bars;
  const raw: Values = closes.map((close, i) => {
    if (i < n - 1) return null;
    const high = Math.max(...highs.slice(i - n + 1, i + 1));
    const low = Math.min(...lows.slice(i - n + 1, i + 1));
    return high === low ? null : ((close - low) / (high - low)) * 100;
  });
  const k = meanOfDefined(raw, smooth);
  return { k, d: meanOfDefined(k, smooth) };
}

/** 最近 n 个值的简单均值；其中任何一个为 null 时结果也是 null（不跳过缺失值）。 */
function meanOfDefined(values: Values, n: number): Values {
  return values.map((_, i) => {
    if (i < n - 1) return null;
    const window = values.slice(i - n + 1, i + 1);
    return window.some((value) => value === null)
      ? null
      : (window as number[]).reduce((sum, value) => sum + value, 0) / n;
  });
}

// 波动率 --------------------------------------------------------------------------------------------

/**
 * 布林带（Bollinger，2001）：中轨是最近 n 个收盘的简单均值，上下轨分别加减 k 倍的总体标准差
 * （注意是总体口径，不是样本口径，与 TA-Lib 的 BBANDS 一致）。
 * - %B：收盘在上下轨之间的相对位置（下轨为 0，上轨为 1）。
 * - 带宽：上下轨距离 ÷ 中轨，用百分比表示。
 *
 * 总体标准差与样本标准差在 n 小时差得不少，所以这个口径必须写明。
 */
function bollinger(
  closes: readonly number[],
  n: number,
  k: number,
): { upper: Values; middle: Values; lower: Values; percentB: Values; bandwidth: Values } {
  const middle = sma(closes, n);
  const width = middle.map((mean, i) => {
    if (mean === null) return null;
    const window = closes.slice(i - n + 1, i + 1);
    return k * Math.sqrt(window.reduce((sum, close) => sum + (close - mean) ** 2, 0) / n);
  });
  const upper = middle.map((mean, i) => (mean === null ? null : mean + (width[i] as number)));
  const lower = middle.map((mean, i) => (mean === null ? null : mean - (width[i] as number)));
  const percentB = closes.map((close, i) => {
    const spread = width[i];
    return spread === null || spread === undefined || spread === 0
      ? null
      : (close - (lower[i] as number)) / (2 * spread);
  });
  const bandwidth = middle.map((mean, i) =>
    mean === null || mean === 0 ? null : ((2 * (width[i] as number)) / mean) * 100,
  );
  return { upper, middle, lower, percentB, bandwidth };
}

/**
 * 真实波幅（Wilder，1978）：从第二个交易日开始，每个交易日取以下三者中最大的：
 * 当日最高减最低、|当日最高 − 前收|、|当日最低 − 前收|。
 *
 * 为什么要带上「前收」：跳空缺口不体现在当日高低之间，只体现在和前一天的关系里。
 */
function trueRange(bars: Ranged, i: number): number {
  const { highs, lows, closes } = bars;
  const high = highs[i] as number;
  const low = lows[i] as number;
  const prior = closes[i - 1] as number;
  return Math.max(high - low, Math.abs(high - prior), Math.abs(low - prior));
}

/**
 * 平均真实波幅 ATR（Wilder，1978）：对真实波幅用 alpha = 1/n 平滑，
 * 种子取最初 n 个真实波幅的均值。
 *
 * 注意从第二个交易日开始算：每天的波幅都要用到前一天的收盘，第一天没有前收。
 */
function atr(bars: Ranged, n: number): Values {
  const out: Values = bars.closes.map(() => null);
  if (bars.closes.length <= n) return out;
  let level = 0;
  for (let i = 1; i <= n; i++) level += trueRange(bars, i);
  level /= n;
  out[n] = level;
  for (let i = n + 1; i < bars.closes.length; i++) {
    level = (level * (n - 1) + trueRange(bars, i)) / n;
    out[i] = level;
  }
  return out;
}

/**
 * 趋向体系（Wilder，1978）：
 * - +DI / -DI：上涨方向运动与下跌方向运动分别平滑后，占「平滑后的真实波幅」的百分比。
 * - ADX：对两者差距的平滑（100 × |+DI − −DI| ÷ (+DI + −DI)）。
 *
 * 平滑口径与 TA-Lib 一致：累加和从最初 n−1 个运动开始，之后按 Wilder 规则递推
 * （新和 = 旧和 − 旧和/n + 新运动）。因此 DI 从第 n 个交易日开始有值；
 * ADX 从第 2n−1 个交易日起，先取最初 n 个指数的均值，之后用 alpha = 1/n 递推。
 *
 * 这套递推之所以要写清：ADX 的起始位置算错一格，整条曲线的相位就都偏了。
 */
function adx(bars: Ranged, n: number): { plus: Values; minus: Values; adx: Values } {
  const { highs, lows, closes } = bars;
  const plus: Values = closes.map(() => null);
  const minus: Values = closes.map(() => null);
  const index: Values = closes.map(() => null);
  let up = 0;
  let down = 0;
  let range = 0;
  let indexes = 0;
  let level = 0;
  for (let i = 1; i < closes.length; i++) {
    const rise = (highs[i] as number) - (highs[i - 1] as number);
    const fall = (lows[i - 1] as number) - (lows[i] as number);
    const upMove = rise > 0 && rise > fall ? rise : 0;
    const downMove = fall > 0 && fall > rise ? fall : 0;
    const tr = trueRange(bars, i);
    if (i < n) {
      up += upMove;
      down += downMove;
      range += tr;
      continue;
    }
    up = up - up / n + upMove;
    down = down - down / n + downMove;
    range = range - range / n + tr;
    const plusDI = range === 0 ? 0 : (100 * up) / range;
    const minusDI = range === 0 ? 0 : (100 * down) / range;
    plus[i] = plusDI;
    minus[i] = minusDI;
    const spread = plusDI + minusDI === 0 ? 0 : (100 * Math.abs(plusDI - minusDI)) / (plusDI + minusDI);
    if (i < 2 * n - 1) indexes += spread;
    else if (i === 2 * n - 1) level = (indexes + spread) / n;
    else level = (level * (n - 1) + spread) / n;
    if (i >= 2 * n - 1) index[i] = level;
  }
  return { plus, minus, adx: index };
}

// 窗口内的统计事实 ---------------------------------------------------------------------------------------

/** 某一天的值。 */
type Dated = { date: string; value: number };

/** 一条线在这个窗口里的表现：窗口内的值，以及每交易日的最小二乘斜率（用斜率方向判断趋势）。 */
export type Facts = {
  values: number;
  start: Dated;
  end: Dated;
  change: number;
  min: Dated;
  max: Dated;
  /** 只有一个值时无法算斜率，返回 null。 */
  slope: number | null;
};

/** 从 `from` 那一天起，这条线的统计事实；那天之后没有值就返回 null。 */
export function factsOf(dates: readonly string[], values: Values, from: number): Facts | null {
  const points: { i: number; value: number }[] = [];
  for (let i = from; i < values.length; i++) {
    const value = values[i];
    if (value !== null && value !== undefined) points.push({ i, value });
  }
  const [first] = points;
  const last = points.at(-1);
  if (!first || !last) return null;
  const at = (point: { i: number; value: number }) => ({
    date: dates[point.i] as string,
    value: point.value,
  });
  let min = first;
  let max = first;
  for (const point of points) {
    if (point.value < min.value) min = point;
    if (point.value > max.value) max = point;
  }
  const meanI = points.reduce((sum, point) => sum + point.i, 0) / points.length;
  const meanV = points.reduce((sum, point) => sum + point.value, 0) / points.length;
  const spread = points.reduce((sum, point) => sum + (point.i - meanI) ** 2, 0);
  const slope =
    spread === 0
      ? null
      : points.reduce((sum, point) => sum + (point.i - meanI) * (point.value - meanV), 0) / spread;
  return {
    values: points.length,
    start: at(first),
    end: at(last),
    change: last.value - first.value,
    min: at(min),
    max: at(max),
    slope,
  };
}

/** 一次交叉：某条线收盘时跑到另一条线（或某个水平）的另一侧的那一天。 */
type Crossing = { date: string; direction: "above" | "below" };

/**
 * 从 `from` 起，线 a 跑到 b（另一条线或一个水平）另一侧的那些交易日。判定规则：
 * 必须「前一个交易日在另一侧」才算交叉——两者相等、或任一缺值的日子不算站在任何一侧。
 *
 * 同时给出两个定位：从 `from` 起两者都有值的第一个交易日，以及最后一天 a 站在哪一侧。
 * 为什么强调「相等不算一侧」：金叉死叉在相等那天没有方向，把它算进去会凭空多出一次交叉。
 */
export function crossingsOf(
  dates: readonly string[],
  a: Values | readonly number[],
  b: Values | readonly number[] | number,
  from: number,
): { since: string | null; side: "above" | "below" | null; crossings: Crossing[] } {
  const crossings: Crossing[] = [];
  let since: string | null = null;
  let side = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = typeof b === "number" ? b : b[i];
    if (x === null || x === undefined || y === null || y === undefined) continue;
    if (i >= from) since ??= dates[i] as string;
    if (x === y) continue;
    const now = x > y ? 1 : -1;
    if (side !== 0 && now !== side && i >= from) {
      crossings.push({ date: dates[i] as string, direction: now > 0 ? "above" : "below" });
    }
    side = now;
  }
  return { since, side: side > 0 ? "above" : side < 0 ? "below" : null, crossings };
}

// 按要求计算的指标 ---------------------------------------------------------------------------------------

/** 一次调用里要算的一个指标：名字与周期参数（没给就用默认值）。 */
type Request = { name: IndicatorName; periods?: readonly number[] | undefined };

/** 这条线怎么显示：带窗口统计与最近几个值、只带窗口统计、还是只带最新一个值。 */
type Weight = "lead" | "facts" | "latest";

export type Line = {
  /** 它在 payload 里的列名，比如 rsi_14。 */
  column: string;
  label: string;
  weight: Weight;
  latest: Dated | null;
  facts: Facts | null;
};

/**
 * 某一类交叉的汇总：窗口内两者都有值的第一个交易日（没有则 null）、最后一天处在哪一侧、
 * 从那天起的交叉总次数，以及每一次的文字描述（最新的在前）。
 */
type Crossings = {
  kind: string;
  since: string | null;
  side: "above" | "below" | null;
  total: number;
  events: { date: string; event: string }[];
};

export type Indicator = {
  name: IndicatorName;
  periods: number[];
  /** Such as RSI(14). */
  label: string;
  definition: string;
  /** Sessions the first value needs. */
  needs: number;
  lines: Line[];
  crossings: Crossings[];
};

/** A line as computed, before its facts. */
type Computed = { column: string; label: string; weight: Weight; values: Values };
/** A crossing kind as computed: the lines, and the words for each direction. */
type Kind = {
  kind: string;
  a: Values | readonly number[];
  b: Values | readonly number[] | number;
  above: string;
  below: string;
};

/** The indicators asked, their columns aligned with the bars' dates, and facts from session `from` on. */
export function indicatorsOf(
  bars: Bars,
  requests: readonly Request[],
  from: number,
): { columns: Record<string, Values>; results: (Indicator | { label: string; error: string })[] } {
  const columns: Record<string, Values> = {};
  const seen = new Set<string>();
  const results: (Indicator | { label: string; error: string })[] = [];
  for (const request of requests) {
    const periods = [...(request.periods ?? PERIODS[request.name].defaults)];
    const label = `${request.name.toUpperCase()}(${periods.join(", ")})`;
    if (seen.has(label)) continue;
    seen.add(label);
    const built = build(bars, request.name, periods);
    if ("error" in built) {
      results.push({ label, error: built.error });
      continue;
    }
    if (bars.closes.length < built.needs) {
      results.push({
        label,
        error: `${built.label} needs ${built.needs} sessions for its first value; the series has ${bars.closes.length}`,
      });
      continue;
    }
    for (const line of built.lines) columns[line.column] = line.values;
    results.push({
      name: request.name,
      periods,
      label: built.label,
      definition: built.definition,
      needs: built.needs,
      lines: built.lines.map((line) => ({
        column: line.column,
        label: line.label,
        weight: line.weight,
        latest: latestOf(bars.dates, line.values),
        facts: line.weight === "latest" ? null : factsOf(bars.dates, line.values, from),
      })),
      crossings: built.kinds.map(({ kind, a, b, above, below }) => {
        const { since, side, crossings } = crossingsOf(bars.dates, a, b, from);
        const events = crossings.reverse();
        return {
          kind,
          since,
          side,
          total: events.length,
          events: events.map((one) => ({ date: one.date, event: one.direction === "above" ? above : below })),
        };
      }),
    });
  }
  return { columns, results };
}

/** The last value of a line, with its date. */
function latestOf(dates: readonly string[], values: Values): Dated | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const value = values[i];
    if (value !== null && value !== undefined) return { date: dates[i] as string, value };
  }
  return null;
}

/** One indicator's lines, crossings and definition, or why its periods do not fit it. */
function build(
  bars: Bars,
  name: IndicatorName,
  periods: number[],
):
  | { label: string; definition: string; needs: number; lines: Computed[]; kinds: Kind[] }
  | { error: string } {
  const { closes } = bars;
  const counts: { readonly [N in IndicatorName]: readonly number[] } = {
    sma: [1, 2],
    ema: [1, 2],
    rsi: [1],
    macd: [3],
    bollinger: [1],
    atr: [1],
    adx: [1],
    stochastic: [2],
    roc: [1],
  };
  if (!counts[name].includes(periods.length)) {
    return { error: `${name} takes ${PERIODS[name].names}; ${periods.length} given` };
  }
  const [n = 0, m = 0, s = 0] = periods;
  const ranged = name === "atr" || name === "adx" || name === "stochastic";
  const unranged = bars.closes.filter((_, i) => bars.highs[i] === null || bars.lows[i] === null).length;
  if (ranged && unranged) {
    return {
      error: `${name} needs the high and low of every session; the source does not give them for ${unranged} of ${bars.closes.length}`,
    };
  }
  const withRange = bars as Ranged;
  const close = (line: Values, label: string): Kind => ({
    kind: `close vs ${label}`,
    a: closes,
    b: line,
    above: "above",
    below: "below",
  });
  switch (name) {
    case "sma":
    case "ema": {
      if (periods.length === 2 && n >= m) {
        return { error: `${name} takes a fast length below the slow one; ${n} and ${m} given` };
      }
      const word = name.toUpperCase();
      const lines = periods.map((length) => ({
        column: `${name}_${length}`,
        label: `${word} ${length}`,
        weight: "lead" as const,
        values: name === "sma" ? sma(closes, length) : ema(closes, length),
      }));
      const [fast, slow] = lines;
      const golden = name === "sma" && n === 50 && m === 200;
      return {
        label: `${word}(${periods.join(", ")})`,
        definition:
          name === "sma"
            ? "simple moving average: the mean of the last n closes"
            : "exponential moving average of closes: alpha 2 / (n + 1), seeded with the simple mean of the first n closes (TA-Lib)",
        needs: Math.max(...periods),
        lines,
        kinds: [
          ...lines.map((line) => close(line.values, line.label)),
          ...(fast && slow
            ? [
                {
                  kind: `${fast.label} vs ${slow.label}${golden ? " (golden and death crosses)" : ""}`,
                  a: fast.values,
                  b: slow.values,
                  above: golden ? "golden cross" : "above",
                  below: golden ? "death cross" : "below",
                },
              ]
            : []),
        ],
      };
    }
    case "rsi": {
      const values = rsi(closes, n);
      return {
        label: `RSI(${n})`,
        definition: `Wilder's relative strength index: 100 x average gain / (average gain + average loss) of the changes between closes, each average seeded with the plain mean of the first ${n} changes, then smoothed with alpha 1/${n} (TA-Lib); 0 to 100, 70 and 30 the customary thresholds`,
        needs: n + 1,
        lines: [{ column: `rsi_${n}`, label: `RSI ${n}`, weight: "lead", values }],
        kinds: [
          { kind: "RSI vs 70", a: values, b: 70, above: "into above 70", below: "back below 70" },
          { kind: "RSI vs 30", a: values, b: 30, above: "back above 30", below: "into below 30" },
        ],
      };
    }
    case "macd": {
      if (n >= m) return { error: `macd takes a fast length below the slow one; ${n} and ${m} given` };
      const result = macd(closes, n, m, s);
      const suffix = periods.join("_");
      return {
        label: `MACD(${periods.join(", ")})`,
        definition: `Appel's MACD: EMA ${n} of closes minus EMA ${m} (both starting on the slow one's first session, TA-Lib); the signal is the EMA ${s} of the line; the histogram is the line minus the signal; in price units`,
        needs: m + s - 1,
        lines: [
          { column: `macd_${suffix}`, label: "MACD line", weight: "lead", values: result.line },
          { column: `macd_signal_${suffix}`, label: "signal", weight: "latest", values: result.signal },
          {
            column: `macd_histogram_${suffix}`,
            label: "histogram",
            weight: "lead",
            values: result.histogram,
          },
        ],
        kinds: [
          { kind: "MACD vs signal", a: result.line, b: result.signal, above: "above", below: "below" },
          { kind: "MACD vs zero", a: result.line, b: 0, above: "above", below: "below" },
        ],
      };
    }
    case "bollinger": {
      const bands = bollinger(closes, n, 2);
      return {
        label: `BOLLINGER(${n})`,
        definition: `Bollinger bands: the simple mean of the last ${n} closes, 2 population standard deviations above and below (TA-Lib); %B places the close between the bands (0 at the lower, 1 at the upper); bandwidth is the bands' distance apart as a percent of the middle`,
        needs: n,
        lines: [
          { column: `bb_upper_${n}`, label: "upper", weight: "latest", values: bands.upper },
          { column: `bb_middle_${n}`, label: "middle", weight: "latest", values: bands.middle },
          { column: `bb_lower_${n}`, label: "lower", weight: "latest", values: bands.lower },
          { column: `bb_percent_b_${n}`, label: "%B", weight: "lead", values: bands.percentB },
          { column: `bb_bandwidth_${n}`, label: "bandwidth %", weight: "lead", values: bands.bandwidth },
        ],
        kinds: [
          {
            kind: "close vs upper band",
            a: closes,
            b: bands.upper,
            above: "outside above",
            below: "back inside",
          },
          {
            kind: "close vs lower band",
            a: closes,
            b: bands.lower,
            above: "back inside",
            below: "outside below",
          },
        ],
      };
    }
    case "atr":
      return {
        label: `ATR(${n})`,
        definition: `Wilder's average true range: the true range (the largest of high - low, |high - prior close| and |low - prior close|) smoothed with alpha 1/${n}, seeded with the mean of the first ${n} (TA-Lib); in price units`,
        needs: n + 1,
        lines: [{ column: `atr_${n}`, label: `ATR ${n}`, weight: "lead", values: atr(withRange, n) }],
        kinds: [],
      };
    case "adx": {
      const result = adx(withRange, n);
      return {
        label: `ADX(${n})`,
        definition: `Wilder's directional movement: +DI and -DI are the smoothed upward and downward moves as a percent of the smoothed true range; ADX is the smoothed 100 |+DI - -DI| / (+DI + -DI); Wilder's smoothing over ${n}, as TA-Lib seeds it; ADX above 25 customarily reads as a trend`,
        needs: 2 * n,
        lines: [
          { column: `adx_${n}`, label: `ADX ${n}`, weight: "lead", values: result.adx },
          { column: `plus_di_${n}`, label: "+DI", weight: "facts", values: result.plus },
          { column: `minus_di_${n}`, label: "-DI", weight: "facts", values: result.minus },
        ],
        kinds: [{ kind: "ADX vs 25", a: result.adx, b: 25, above: "above", below: "below" }],
      };
    }
    case "stochastic": {
      const result = stochastic(withRange, n, m);
      return {
        label: `STOCHASTIC(${n}, ${m})`,
        definition: `Lane's slow stochastic: where the close sits in the high-low range of the last ${n} sessions (0 at the low, 100 at the high), %K its simple mean over ${m}, %D the simple mean of %K over ${m} (TA-Lib STOCH); 80 and 20 the customary thresholds`,
        needs: n + 2 * (m - 1),
        lines: [
          { column: `stoch_k_${n}_${m}`, label: "%K", weight: "lead", values: result.k },
          { column: `stoch_d_${n}_${m}`, label: "%D", weight: "facts", values: result.d },
        ],
        kinds: [],
      };
    }
    case "roc":
      return {
        label: `ROC(${n})`,
        definition: `rate of change: the percent change of the close over ${n} sessions, 100 (close / close ${n} sessions earlier - 1)`,
        needs: n + 1,
        lines: [{ column: `roc_${n}`, label: `ROC ${n}`, weight: "lead", values: roc(closes, n) }],
        kinds: [],
      };
  }
}
