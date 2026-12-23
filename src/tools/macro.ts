// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 宏观指标与其他参照序列（CPI、失业率、利率、GDP 等），每个值都带「什么时候可知」。
 *
 * ── 「什么时候可知」为什么必须带 ──
 * 宏观数据发布延迟且会被修订。CPI 说的是 8 月，但到 9 月中才公布；
 * 少了这个时间，模型就会拿「9 月才发布的 8 月数据」去解释「8 月的行情」，那是前视偏差。
 *
 * ── 搜索为什么只认确定的匹配 ──
 * 序列名相似度很容易误判（CPIAUCSL 与 CPILFESL 只差几个字母，一个是整体一个是核心）。
 * 所以模糊命中时不猜，而是把候选列出来让模型按 key 选——猜错一个序列，整段分析都是错的。
 */
import { z } from "zod";
import { message } from "../contracts/index.js";
import type { MacroSeries, SeriesMeta, SeriesObservation } from "../data/capabilities.js";
import { referenceTo } from "./references.js";
import { defineTool, ToolRefusalError } from "./tool.js";
import { fieldNotes, isoDate, oneLine, provenanceOf, roomIn, shownOf } from "./tool-text.js";

type Meta = SeriesMeta;
type Observation = SeriesObservation;
/**
 * 不同单位种类下，变化量该怎么写。三种情况必须分开：
 * - 本身是百分比的值（如失业率）：变化写百分点差（4.2% → 4.5% 是 +0.3 个百分点，不是 +7%）。
 * - 指数类（如 PMI）：变化写点数差。
 * - 水平值：变化写百分比。
 *
 * 混用会差出上百倍，而数字本身看着都像模像样——这是宏观分析里最容易出的错。
 */
const DIFFERENCES: Record<string, string> = {
  percent: "percentage points",
  percentage_points: "percentage points",
  index_points: "index points",
};
/** Months between a period and the one before it, by period kind; others use the observation before. */
const PERIOD_MONTHS: Record<string, number> = { month: 1, quarter: 3, half_year: 6, year: 12 };

const bare = (key: string) => key.replace(/^series:/, "");

function describe(meta: Meta): string {
  const published = meta.as_published;
  return oneLine(
    [
      `${oneLine(meta.name)} (key ${bare(meta.key)})`,
      published?.unit ?? meta.unit?.kind ?? "unit not stated",
      published?.frequency ?? meta.frequency ?? "frequency not stated",
      published?.seasonal_adjustment ?? meta.seasonal_adjustment ?? "",
      meta.shape === "bars" ? "daily price bars" : "",
    ]
      .filter(Boolean)
      .join(", "),
  );
}

/** The first day of the period `months` before the one starting on `start`. */
function monthsBefore(start: string, months: number): string {
  const day = new Date(`${start}T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() - months);
  return day.toISOString().slice(0, 10);
}

const CANDIDATES = z.object({
  query: z.string(),
  /** The series it may mean, each described with its key. */
  candidates: z.array(z.string()),
});
const PERIOD = z.object({
  label: z.string(),
  start: z.string().nullable(),
  value: z.number().nullable(),
  /** When the value became known. */
  known_from: z.string().nullable(),
  status: z.string().nullable(),
  evidence: z.string().nullable(),
  /** A component's band, kept out of the label so it can be read as its own column. */
  rating: z.string().optional(),
  notes: z.string().optional(),
});
const OBSERVATIONS = z.object({
  key: z.string(),
  series: z.string(),
  empty_because: z.string().optional(),
  latest: z.string().optional(),
  missing: z.array(z.string()),
  /** Oldest first. */
  periods: z.array(PERIOD),
  /** `end` for the earlier periods, when there are more. */
  continue_end: z.string().nullable(),
});

export function macroSeriesTool(macro: MacroSeries) {
  return defineTool({
    name: "macro_series",
    description:
      "A macro indicator or reference series: its latest periods, each value with when it became known. " +
      'Covers inflation ("CPI", "core PCE"), employment ("nonfarm payrolls", "unemployment rate"), ' +
      'rates ("10-year Treasury yield", "2-year", "fed funds rate", "yield curve"), volatility ("VIX"), ' +
      'money ("M2"), and market sentiment ("fear and greed", "CNN fear and greed", "sentiment index"). ' +
      "Name it in plain words or give its key from an earlier answer.",
    kind: "data",
    parallelSafe: true,
    input: z.object({
      series: z.string().trim().min(2).max(120).describe("A name, an external code such as UNRATE, or a key"),
      periods: z
        .number()
        .int()
        .min(1)
        .max(72)
        .default(13)
        .describe(
          "Latest periods to read (13 covers a year earlier for monthly data, up to 72 for six years)",
        ),
      end: isoDate.optional().describe("The latest period to include, by its first day; for paging back"),
    }),
    output: z.union([OBSERVATIONS, CANDIDATES]),
    async run({ series, periods, end }, { signal }) {
      // 解析序列：给的如果是 key 就直接用；给的是名字就得搜，而且必须搜出确定的唯一匹配。
      let key: string;
      if (/^(series:)?[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(series)) key = bare(series);
      else {
        const search = await macro.search(series, { signal });
        const found = search.data;
        const wanted = series.toLowerCase();
        const exact = found.filter((meta) => meta.name.toLowerCase() === wanted || bare(meta.key) === wanted);
        // 只有名字或 key 完全一致才算确定。模糊搜索只搜出一条也不算数——
        // 那可能只是「库里只有一个相似的」，不是同一个东西。
        const chosen = exact.length === 1 ? exact[0] : undefined;
        if (!found.length)
          throw new ToolRefusalError(`No series matched "${series}". Try another name or a broader term.`);
        if (!chosen) {
          return {
            payload: { query: series, candidates: found.map(describe) },
            provenance: provenanceOf(search),
            summary: message("tool.seriesCandidates", { count: found.length }),
          };
        }
        if (chosen.shape === "bars") {
          throw new ToolRefusalError(
            `${describe(chosen)} is a price series with daily bars, which this tool does not read.`,
          );
        }
        key = bare(chosen.key);
      }

      const sourced = await macro.observations(key, { limit: periods, ...(end ? { end } : {}) }, { signal });
      const answer = sourced.data;
      const meta = answer.series;
      const coverage = answer.coverage;
      const observations = answer.observations ?? [];
      const base = {
        key,
        series: describe(meta),
        missing: (coverage?.missing ?? []).map(
          (m) => `${m.period?.label ?? "?"}${m.reason ? ` (${m.reason})` : ""}`,
        ),
        periods: observations.map((o) => {
          const notes = fieldNotes(o.field_states);
          return {
            label: o.period.label,
            start: o.period.start ?? null,
            value: typeof o.value === "number" ? o.value : null,
            known_from: o.known_from ?? null,
            status: o.status ?? null,
            evidence: o.evidence ?? null,
            ...(o.rating ? { rating: o.rating } : {}),
            ...(notes ? { notes } : {}),
          };
        }),
        continue_end: coverage?.continue_end ?? null,
      };
      const provenance = provenanceOf(sourced, {
        subject: key,
        as_of: observations.at(-1)?.period.start,
      });
      if (!observations.length) {
        return {
          payload: {
            ...base,
            empty_because: `No periods are served${coverage?.complete_reason ? ` (${coverage.complete_reason})` : ""}.`,
          },
          provenance,
          summary: message("tool.seriesEmpty"),
        };
      }
      return {
        payload: { ...base, latest: latestLine(observations, String(meta.unit?.kind ?? "")) },
        provenance,
        summary: message("tool.series", {
          count: observations.length,
          latest: (observations.at(-1) as Observation).period.label,
        }),
      };
    },
    render(answer, { id, room }) {
      if ("candidates" in answer) {
        return [
          `"${answer.query}" is not certain to mean one series; call macro_series again with the key of the one you mean:`,
          ...answer.candidates.map((line) => `- ${line}`),
        ];
      }
      const head = [answer.series, ...(answer.empty_because ? [answer.empty_because] : [])];
      if (!answer.periods.length) return head;
      head.push(answer.latest ?? "", "periods, newest first:");
      const rows = [...answer.periods].reverse().map((o) => {
        const known = o.known_from ? `, known from ${o.known_from.slice(0, 10)}` : "";
        const value = o.value !== null ? String(o.value) : `no value${o.status ? ` (${o.status})` : ""}`;
        // 分项的分档写在数值后面，不塞进名字里：这样每一行都是「名称/数值/分档」同一顺序，
        // 分档那一列能对齐着一眼扫下来。
        const band = o.rating ? `  ${o.rating}` : "";
        return `${o.label}: ${value}${band}${known}${o.evidence ? ` (${o.evidence})` : ""}${o.notes && o.value === null ? `; ${o.notes}` : ""}`;
      });
      const tail = [
        ...(answer.missing.length ? [`missing periods: ${answer.missing.join(", ")}`] : []),
        ...(answer.continue_end
          ? [`earlier periods: macro_series with series=${answer.key}, end=${answer.continue_end}`]
          : []),
      ];
      return [
        ...head,
        ...shownOf(rows, roomIn(room, head, tail), id ? referenceTo(id, "periods") : undefined),
        ...tail,
      ];
    },
  });
}

/**
 * 最新一期与前一期、以及去年同期的对比，先按日期选期次；缺期次或没有值的项，这个对比就标为不可用。
 *
 * ── 为什么只认带日期的期次 ──
 * 一条序列里可能混着不是「期次」的行：比如情绪指数的各个分项、参考点，它们也是行。
 * 如果简单取「最后一行」当最新，就会拿总数去和某个恰好最后写入的分项比，得出荒谬的结论。
 * 所以先按「有没有日期」过滤，再按日期排序，而不是按行序。
 */
function latestLine(observations: Observation[], kind: string): string {
  const dated = observations.filter(
    (o) =>
      o.period.kind === "day" ||
      o.period.kind === "month" ||
      o.period.kind === "quarter" ||
      o.period.kind === "half_year" ||
      o.period.kind === "year",
  );
  const latest = dated.at(-1);
  if (!latest) return "";
  const months = PERIOD_MONTHS[latest.period.kind ?? ""];
  const start = latest.period.start ?? "";
  const previous =
    months && start ? dated.find((o) => o.period.start === monthsBefore(start, months)) : dated.at(-2);
  const yearEarlier = start ? dated.find((o) => o.period.start === monthsBefore(start, 12)) : undefined;
  const change = (from: Observation | undefined, label: string) => {
    if (typeof latest.value !== "number")
      return `${label}: not available (no value for ${latest.period.label})`;
    if (!from) return `${label}: not available (that period is not in this answer)`;
    if (typeof from.value !== "number") return `${label}: not available (no value for ${from.period.label})`;
    const difference = latest.value - from.value;
    const sign = (value: number) => (value >= 0 ? "+" : "");
    if (DIFFERENCES[kind]) {
      return `${label}: ${sign(difference)}${difference.toFixed(2)} ${DIFFERENCES[kind]} (from ${from.value} in ${from.period.label})`;
    }
    if (from.value === 0) return `${label}: not available (the earlier value is 0)`;
    const percent = (difference / Math.abs(from.value)) * 100;
    return `${label}: ${sign(percent)}${percent.toFixed(2)}% (from ${from.value} in ${from.period.label})`;
  };
  return `Latest: ${typeof latest.value === "number" ? latest.value : "no value"} for ${latest.period.label}; ${change(previous, "change from the period before")}; ${change(yearEarlier, "change from a year earlier")}`;
}
