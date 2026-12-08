// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 序列之间的皮尔逊相关系数：默认用日简单收益率算，也可以改用水平值（levels）；
 * 对齐方式沿用 series.ts 的规则（都带日期就取共同日期，都不带就按位置）。
 *
 * ── 为什么默认用收益率而不是价格 ──
 * 两条都在涨的价格序列，相关系数会接近 1，但那只是「都跟着大盘涨」。
 * 用收益率才能看出「扣掉共同趋势之后，它们是否还同步」。
 */
import { align, type Series, simpleReturns } from "./series.js";

export type { Series } from "./series.js";

type Correlation = {
  of: "returns" | "levels";
  /** Aligned observations (dates, or positions) the figures come from; returns number one fewer. */
  observations: number;
  from?: string;
  to?: string;
  labels: string[];
  /** Row i, column j: the correlation of series i with series j; null when either does not move. */
  matrix: (number | null)[][];
};

const LEAST = 3;

export function correlate(
  series: readonly Series[],
  of: "returns" | "levels",
): Correlation | { error: string } {
  const aligned = align(series);
  if ("error" in aligned) return aligned;
  const { columns, dates } = aligned;
  const observations = columns[0]?.length ?? 0;
  // 判断样本够不够时，数的是「真正参与相关计算的点数」：
  // 用收益率算时，N 个日期只有 N−1 个收益率，所以要少算一个。
  const points = of === "returns" ? Math.max(0, observations - 1) : observations;
  if (points < LEAST) {
    const who = series.length === 2 ? `${series[0]?.label} and ${series[1]?.label}` : "the series";
    const shared = `${observations} ${dates ? "dates" : "values"}${of === "returns" ? `, so ${points} returns` : ""}`;
    return { error: `${who} share ${shared}; a correlation needs at least ${LEAST}` };
  }
  if (of === "returns") {
    const index = columns.findIndex((column) => column.some((value) => value <= 0));
    if (index >= 0) {
      return {
        error: `${series[index]?.label} has a value at or below zero, so its returns are not defined; correlate its levels instead`,
      };
    }
  }
  const prepared = of === "returns" ? columns.map(simpleReturns) : columns;
  return {
    of,
    observations,
    ...(dates ? { from: dates[0] as string, to: dates.at(-1) as string } : {}),
    labels: series.map((one) => one.label),
    matrix: prepared.map((row) => prepared.map((column) => pearson(row, column))),
  };
}

function pearson(xs: number[], ys: number[]): number | null {
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
  const mx = mean(xs);
  const my = mean(ys);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  xs.forEach((x, i) => {
    const dx = x - mx;
    const dy = (ys[i] as number) - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  });
  if (vx === 0 || vy === 0) return null;
  // 浮点舍入可能让「自己和自己」的相关系数略微超过 1（比如 1.0000000000000002），
  // 所以最后夹一下范围。不夹的话，矩阵对角线出现 1.0000002 会让人以为算法错了。
  return Math.max(-1, Math.min(1, cov / Math.sqrt(vx * vy)));
}
