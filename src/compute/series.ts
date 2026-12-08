// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把几条数值序列并排对齐：
 * - 每条都带日期时，只保留「所有序列都有的那些日期」。
 * - 都不带日期时，按位置逐个对齐。
 * 另外还提供「相邻值之间的简单收益率」。
 *
 * ── 为什么按日期对齐必须取交集 ──
 * 两个市场休市日不同（A 股和美股），如果按「各取最后 250 个」再硬凑，
 * 第 i 个位置可能是不同的日期。那样算出来的相关系数，反映的是两条不同长度的曲线，
 * 是个数字上说得通、意义上不成立的结果。
 */

export type Series = {
  label: string;
  /** One ISO date per value; without dates, every series must have as many values. */
  dates?: readonly string[];
  /** A missing value (null) is left out with its date. */
  values: readonly (number | null)[];
};

/** The series' values on their shared dates (or positions), a column each; dates when they are dated. */
type Aligned = { columns: number[][]; dates?: string[] };

export function align(series: readonly Series[]): Aligned | { error: string } {
  for (const one of series) {
    if (one.dates && one.dates.length !== one.values.length) {
      return {
        error: `${one.label} has ${one.dates.length} dates and ${one.values.length} values; give one date per value`,
      };
    }
  }
  // 只有部分序列带日期：这时按位置配对就会把不同时期的数值拼在一起（比如把 3 月对上 10 月）。
  // 所以直接拒绝，并要求「要么都给日期，要么都不给」。
  const undated = series.find((one) => !one.dates);
  if (undated && series.some((one) => one.dates)) {
    return { error: `give dates for every series or for none: ${undated.label} has none` };
  }
  return undated ? byPosition(series) : byDate(series);
}

/** Simple returns between neighbouring values, one fewer than the values. */
export function simpleReturns(values: readonly number[]): number[] {
  return values.slice(1).map((value, i) => value / (values[i] as number) - 1);
}

function byDate(series: readonly Series[]): Aligned {
  const maps = series.map((one) => {
    const map = new Map<string, number>();
    one.values.forEach((value, i) => {
      if (value !== null && Number.isFinite(value))
        map.set((one.dates as readonly string[])[i] as string, value);
    });
    return map;
  });
  const [first, ...rest] = maps;
  const dates = [...(first?.keys() ?? [])].filter((date) => rest.every((map) => map.has(date))).sort();
  return { columns: maps.map((map) => dates.map((date) => map.get(date) as number)), dates };
}

function byPosition(series: readonly Series[]): Aligned | { error: string } {
  const lengths = new Set(series.map((one) => one.values.length));
  if (lengths.size > 1) {
    const counts = series.map((one) => `${one.label} has ${one.values.length}`).join(", ");
    return { error: `series without dates must have as many values each: ${counts}` };
  }
  const gap = series.find((one) => one.values.some((value) => value === null || !Number.isFinite(value)));
  if (gap) return { error: `${gap.label} has missing values; give dates so they can be left out` };
  return { columns: series.map((one) => one.values as number[]) };
}

/** `value` to `digits` decimals, as figures are reported. */
export function round(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}
