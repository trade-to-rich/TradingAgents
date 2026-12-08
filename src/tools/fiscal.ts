// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 判断某个季度是财年里的第几季，依据是公司自己的年度期间。
 *
 * ── 为什么要从年报推 ──
 * 不同公司的财年起点不同：苹果 9 月底结束，微软 6 月底结束。
 * 光看「2026-03-31」这个日期，无法知道它是第一季还是第四季。
 * 所以要看这个季度的结束日落在哪一个年报期间里，再从那个期间的起点数过来。
 *
 * ── 跨年那一季怎么办 ──
 * 最近一个年报之后（本财年进行中）的季度，从那个年报的结束日往后数，最多数一年。
 *
 * ── 数不出来就不标 ──
 * 其他情况一律留空，不猜。标错一个财季，会让「环比」看起来像「同比」，
 * 那是最难被发现的错误之一。
 *
 * ── 年份用结束月份命名 ──
 * 不用公司自己的叫法（比如「FY2026 Q1」），因为那套约定取决于数据源没给的惯例。
 * 统一按「结束在几月」来称呼，任何人都能对上直觉。
 */

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAY = 86_400_000;
const QUARTER_DAYS = 365.25 / 4;
/** Days a 52/53-week year can run past 365. */
const YEAR_SLACK_DAYS = 10;

export type FiscalYear = { start: string; end: string };

const time = (date: string) => Date.parse(`${date}T00:00:00Z`);
const monthOf = (ms: number) => {
  const date = new Date(ms);
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
};

/** The quarter (1 to 4) a quarter ending `periodEnd` is, and when its fiscal year ends, from the annual periods given. */
export function fiscalQuarter(
  periodEnd: string,
  years: readonly FiscalYear[],
): { quarter: number; yearEnds: string } | undefined {
  const end = time(periodEnd);
  if (Number.isNaN(end)) return undefined;
  const count = (fromStart: number) => Math.round((end - fromStart) / DAY / QUARTER_DAYS);
  const containing = years.find((year) => time(year.start) <= end && end <= time(year.end));
  if (containing) {
    const quarter = count(time(containing.start));
    return quarter >= 1 && quarter <= 4 ? { quarter, yearEnds: monthOf(time(containing.end)) } : undefined;
  }
  const latest = [...years].sort((a, b) => time(b.end) - time(a.end))[0];
  if (!latest) return undefined;
  const after = time(latest.end);
  if (end <= after || end > after + (365 + YEAR_SLACK_DAYS) * DAY) return undefined;
  const quarter = count(after);
  return quarter >= 1 && quarter <= 4 ? { quarter, yearEnds: monthOf(after + 365 * DAY) } : undefined;
}

/** "fiscal Q2 of the year ending around January 2027", or "" when it cannot be told. */
export function fiscalLabel(periodEnd: string, years: readonly FiscalYear[]): string {
  const fiscal = fiscalQuarter(periodEnd, years);
  return fiscal ? `fiscal Q${fiscal.quarter} of the year ending around ${fiscal.yearEnds}` : "";
}
