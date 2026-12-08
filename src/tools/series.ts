// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 计算类工具吃的价格序列：可以是一条被整份引用的 price_history 结果（{"ref":"e7"}），
 * 也可以是直接给出的序列。统一读成「日期 + 收盘」两列，并带上数据源对它的说明。
 *
 * 为什么要在这一层统一：后面的相关系数、波动率、回撤，都只关心「两条对齐的数值序列」。
 * 两种来源（引用 vs 直接给）分别处理一次，下游就不必各自判断。
 */
import { z } from "zod";
import type { PriceSeries } from "../compute/risk.js";
import { parseInstrument } from "../data/instrument-key.js";
import { BARS, RATES_OUT } from "./price-history.js";
import { NAME_CHARS, referenceTo } from "./references.js";
import { ToolRefusalError, wholeResult } from "./tool.js";
import { isoDate } from "./tool-text.js";

const GIVEN = z.object({
  label: z.string().min(1).max(NAME_CHARS).describe("A name for the series, such as its symbol"),
  dates: z.array(isoDate).describe("One date per value, oldest first"),
  values: z.array(z.number().nullable()).describe("Closes, oldest first"),
  periods_per_year: z
    .union([z.literal(252), z.literal(365)])
    .default(252)
    .describe("Sessions in a year: 252 for exchange trading, 365 for crypto"),
});
// 引用过来的结果保持它原本的记录形态，读取时才校验——
// 这样「引用了什么」是可知的，而不是提前拍平成裸数组、丢掉上下文。
export const SERIES = z
  .union([GIVEN, wholeResult("A price_history result, named by its symbol unless labelled", { named: true })])
  .describe(
    `A price_history result referenced whole (${referenceTo("e7")}, or ${referenceTo("e7")} with a label), or a series given as {label, dates, values}`,
  );
export const RISK_FREE = z
  .number()
  .min(0)
  .max(20)
  .default(0)
  .describe(
    "The risk-free rate in percent a year (4.5 is 4.5%), such as a Treasury bill yield; 0 by default",
  );

/** A series as the compute reads it, with what its source says about it (its currency: null when unstated). */
export type Prepared = PriceSeries & { notes: string[]; basis: string | null; currency: string | null };

/**
 * 可供计算的一条序列：收盘（或利率）、它的交易日历、以及需要注意的地方。
 *
 * 默认拒绝把「利率」当价格用（除非显式传 levels）：
 * 收益率的差值是百分点，不是收益率。拿它算年化波动率会得到一个看似合理、实际毫无意义的数。
 */
export function prepare(input: unknown, { levels = false }: { levels?: boolean } = {}): Prepared {
  const given = GIVEN.safeParse(input);
  if (given.success) {
    const { label, dates, values, periods_per_year } = given.data;
    return { label, dates, values, perYear: periods_per_year, notes: [], basis: null, currency: null };
  }
  // 引用里带了 label（{"ref":"e7","label":"NVDA"}）时，就用这个 label 当它的名字。
  const label = (input as { label?: unknown } | null)?.label;
  const named = typeof label === "string" ? { label } : {};
  const bars = BARS.safeParse(input);
  if (bars.success) {
    const { symbol, quoted_as } = bars.data;
    if (quoted_as === "rate" && !levels) {
      throw new ToolRefusalError(
        `${symbol} is quoted as a rate: its changes are differences in percentage points, not returns. Use calc on its values instead.`,
      );
    }
    return { ...fromBars(bars.data), ...named };
  }
  const interval = (input as { interval?: unknown } | null)?.interval;
  if (interval === "1h" || interval === "15m") {
    throw new ToolRefusalError(
      "returns and risk are computed from daily bars: ask price_history for daily bars",
    );
  }
  const rates = RATES_OUT.safeParse(input);
  if (!rates.success) {
    throw new ToolRefusalError(
      `a series is a price_history result referenced whole (${referenceTo("e7")}, optionally with a label), or a series given as {label, dates, values}`,
    );
  }
  const { pair, dates, basis, complete } = rates.data;
  return {
    label: pair,
    ...named,
    dates,
    values: rates.data.rates,
    perYear: 252,
    notes: [`${pair}: daily reference rates, not market closes`, ...incomplete(pair, complete)],
    basis,
    // 货币对的报价是「一单位基准货币值多少计价货币」（EURUSD 就是 1 欧元兑多少美元）。
    // 所以这个数变大意味着基准货币升值——方向和股票价格的含义不同，别当涨跌看。
    currency: pair.slice(3),
  };
}

/** A price_history result's closes as a series, with what its source says about them. */
export function fromBars(bars: z.output<typeof BARS>): Prepared {
  const { symbol, dates, closes, states, notes, price_basis, complete, incomplete_because, currency } = bars;
  const unsettled = dates.filter((_, i) => states[i]);
  return {
    label: symbol,
    dates,
    values: closes,
    perYear: parseInstrument(symbol).kind === "crypto" ? 365 : 252,
    notes: [
      ...notes.map((note) => `${symbol}: ${note}`),
      ...incomplete(symbol, complete, incomplete_because),
      ...(unsettled.length ? [`${symbol}: not final yet, so may still change: ${unsettled.join(", ")}`] : []),
    ],
    basis: price_basis,
    currency,
  };
}

/** That the source marks a series' history incomplete, and why when it says. */
function incomplete(label: string, complete: boolean | null, because?: string): string[] {
  return complete === false
    ? [`${label}: the source marks this history incomplete${because ? ` (${because})` : ""}`]
    : [];
}

/**
 * 多条序列的价格基准（复权与否）说明：如果大家都一样就合并成一句；不一样、或有的没说，
 * 就逐条列出来。
 *
 * 为什么必须交代：一条复权价和一条不复权价放在一起算相关系数，拆股日那天的假跌会被当成真实下跌。
 */
export function basisNotes(sources: readonly Prepared[]): string[] {
  const bases = new Set(sources.map((one) => one.basis));
  if (bases.size === 1) {
    const [only] = bases;
    return only ? [`price basis, as the sources state it: ${only}`] : [];
  }
  return [
    `the series are stated on different bases (${sources.map((one) => `${one.label} ${one.basis ?? "not stated"}`).join("; ")})`,
  ];
}

/**
 * 同一币种下的一组持仓——只有这样才能把各自的收益率合成组合收益率。
 *
 * 拒绝混币种：直接相加等于假设汇率不变，而汇率波动有时比标本身的波动还大。
 * 数据源没说币种的单独标注出来，不默认当成美元。
 */
export function oneCurrency(tool: string, holdings: readonly Prepared[]): string[] {
  const stated = holdings.filter((one) => one.currency);
  if (new Set(stated.map((one) => one.currency)).size > 1) {
    throw new ToolRefusalError(
      `${tool}: the holdings are quoted in different currencies (${stated.map((one) => `${one.label} ${one.currency}`).join("; ")}); their returns combine only in one currency`,
    );
  }
  const unstated = holdings.filter((one) => !one.currency).map((one) => one.label);
  return unstated.length
    ? [`the currency of ${unstated.join(", ")} is not stated; the holdings are taken to be in one currency`]
    : [];
}

/** A result for one series, or why there is none. */

/** A series' name for the call's label: its given label, or the symbol or pair of the result it is. */
export function labelOf(series: unknown): string {
  const one = series as { label?: string; symbol?: string; pair?: string };
  return one.label ?? one.symbol ?? one.pair ?? "series";
}
