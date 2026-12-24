// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 事件参照系（P1/P2 + 因素标签初稿）：QQQ 历史 ≥8% 回撤的静态台账。
 *
 * ── 检索顺序：先因素，后形状 ──
 * 历史「类似事件」首先指机制同类，而不是跌了多少。所以调用本工具必须先给出
 * 当前识别出的核心因素（factors，来自新闻/宏观/估值的判断），工具再按因素
 * 找同类历史段；跌了多少只决定「同因素历史里有多少段达到过当前深度」。
 * 未给 factors 的调用会被拒绝，避免把「所有回撤的形状分布」当成「同类事件的分布」。
 *
 * ── 分类纪律（对齐 qqq_drivers/config/episode_taxonomy.yaml）──
 * 一段只有一个 nature；真正多机制叠加记 mixed。分位数只在同一 nature 内算，
 * 不跨性质合并；并发只能来自标注为 mixed 的真实实例，不能把两个单因中位数相加。
 *
 * ── 四条硬性约束（对应 learning/事件参照系设计.md 4.4）──
 * 1. N 必须与分布一起出现；N 小的时候代码直接写明「只能当个案看」。
 * 2. 不可得的维度显式写「not available」并给覆盖数（如 real10 2003 年前没有），不留空。
 * 3. 不输出预测性结论。
 * 4. 并发不推算。
 *
 * ── 数据从哪来 ──
 * 读仓库里离线生成好的 CSV（learning/episodes/qqq_drawdown_episodes.csv 及 5–8% 负样本），
 * 可用环境变量 TRADINGAGENTS_EPISODES_CSV 指向别处的同名文件。
 * 因素标签（nature）是软标签，来自 qqq_drivers 的旧 kb / yaml / 年代规则（60/61 有值），
 * 不是 point-in-time 核验过的因果。本地静态数据，所以 provenance 不设 syncs。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { defineTool, type Provenance, ToolRefusalError } from "./tool.js";
import { roomIn, shownOf } from "./tool-text.js";

const ENTRY_DD = 8;
const NEG_FLOOR = 5;
const NEG_CEIL = 8;
const DATASET_ENV = "TRADINGAGENTS_EPISODES_CSV";
const MAX_DATE_FIELDS = ["peak_date", "trough_date", "confirm_date", "full_recovery_date"] as const;

/** 与 qqq_drivers/config/episode_taxonomy.yaml 对齐的因素（下跌性质）。 */
const FACTOR_VALUES = [
  "policy_tighten",
  "trade_policy",
  "exogenous_shock",
  "bubble_unwind",
  "earnings_reset",
  "credit_event",
  "liquidity_shock",
  "mixed",
  "other",
] as const;
const FACTOR = z.enum(FACTOR_VALUES);
type Factor = z.output<typeof FACTOR>;

const FACTOR_LABELS: Record<Factor, string> = {
  policy_tighten: "货币收紧（加息/缩表抬升贴现率）",
  trade_policy: "贸易/关税政策",
  exogenous_shock: "外生冲击（疫情/战争/地缘/灾害）",
  bubble_unwind: "估值泡沫出清",
  earnings_reset: "盈利重置（基本面/指引下修，非泡沫背景）",
  credit_event: "信用事件（利差走阔/融资断裂）",
  liquidity_shock: "流动性/拥挤反转（机械去杠杆）",
  mixed: "多机制叠加",
  other: "其他/未归类",
};
const FACTOR_HINT =
  "policy_tighten (rate/real yields/central bank tightening), trade_policy (tariffs/trade/export controls), " +
  "exogenous_shock (pandemic/war/geopolitical/disaster), bubble_unwind (valuation bubble unwinding), " +
  "earnings_reset (earnings or guidance reset without a bubble backdrop), credit_event (credit spreads widening, " +
  "bank or sovereign credit), liquidity_shock (mechanical deleveraging, vol-target or carry unwind), " +
  "mixed (several mechanisms together), other (identified factor outside the list).";

/** 一个回撤事件（形状 + 事前状态 + 结果 + 参考列 + 因素软标签）。 */
const EPISODE = z.object({
  id: z.string(),
  duration_class: z.enum(["main", "long"]),
  peak_date: z.string(),
  trough_date: z.string(),
  confirm_date: z.string().nullable(),
  full_recovery_date: z.string().nullable(),
  max_drawdown_pct: z.number(),
  max_single_day_drop_pct: z.number().nullable(),
  max_single_day_drop_date: z.string().nullable(),
  days_peak_to_trough: z.number().int().nullable(),
  days_to_confirm: z.number().int().nullable(),
  pre_ret_20d_pct: z.number().nullable(),
  pre_ret_60d_pct: z.number().nullable(),
  pre_dist_ma200_pct: z.number().nullable(),
  policy_rate_level: z.number().nullable(),
  policy_rate_chg60bp: z.number().nullable(),
  dgs10_level: z.number().nullable(),
  dgs10_chg60bp: z.number().nullable(),
  dgs2_level: z.number().nullable(),
  dgs2_chg60bp: z.number().nullable(),
  term_spread_10y2y_bp: z.number().nullable(),
  real10_level: z.number().nullable(),
  real10_chg60bp: z.number().nullable(),
  breakeven10_level: z.number().nullable(),
  credit_baa10y_level: z.number().nullable(),
  credit_baa10y_chg60bp: z.number().nullable(),
  vix_pre_level: z.number().nullable(),
  usdjpy_level: z.number().nullable(),
  usdjpy_chg20_pct: z.number().nullable(),
  vix_peak: z.number().nullable(),
  vix_peak_date: z.string().nullable(),
  credit_baa10y_peak: z.number().nullable(),
  credit_baa10y_widen_bp: z.number().nullable(),
  event_type: z.string().nullable(),
  occurrence: z.number().int().nullable(),
  attribution: z.string().nullable(),
  attribution_author: z.string().nullable(),
  written: z.string().nullable(),
  ref_driver: z.string().nullable(),
  ref_category: z.string().nullable(),
  nature: FACTOR.nullable(),
  nature_source: z.string().nullable(),
});
type Episode = z.output<typeof EPISODE>;

/** 列表里的一行：形状 + 因素标签；完整字段用 episode_id 另取。 */
const LISTED = EPISODE.pick({
  id: true,
  duration_class: true,
  peak_date: true,
  trough_date: true,
  confirm_date: true,
  max_drawdown_pct: true,
  max_single_day_drop_pct: true,
  days_peak_to_trough: true,
  ref_driver: true,
  ref_category: true,
  nature: true,
  nature_source: true,
});

const STATS = z.object({
  median_drawdown_pct: z.number(),
  deepest_drawdown_pct: z.number(),
  shallowest_drawdown_pct: z.number(),
  median_days_peak_to_trough: z.number().nullable(),
  max_days_peak_to_trough: z.number().nullable(),
  reached: z.object({
    pct_10: z.number().int(),
    pct_20: z.number().int(),
    pct_30: z.number().int(),
  }),
  by_now: z
    .object({
      bottomed: z.number().int(),
      still_falling: z.number().int(),
      median_extra_days: z.number().nullable(),
    })
    .nullable(),
});

const PRE_STATE = z.object({
  field: z.string(),
  label: z.string(),
  unit: z.string(),
  available: z.number().int(),
  total: z.number().int(),
  median: z.number().nullable(),
  min: z.number().nullable(),
  max: z.number().nullable(),
});

const FACTOR_REF = z.object({
  factor: FACTOR,
  label: z.string(),
  /** Labelled episodes carrying this factor, over the whole history. */
  n: z.number().int(),
  /** Of those, how many reached at least the current depth. */
  reached_depth: z.number().int(),
  reached_share_pct: z.number().nullable(),
  median_drawdown_pct: z.number().nullable(),
  deepest_drawdown_pct: z.number().nullable(),
  shallowest_drawdown_pct: z.number().nullable(),
  median_days_peak_to_trough: z.number().nullable(),
  episodes: z.array(LISTED),
});

const CONCURRENT = z.object({
  n: z.number().int(),
  reached_depth: z.number().int(),
  median_drawdown_pct: z.number().nullable(),
  deepest_drawdown_pct: z.number().nullable(),
  episodes: z.array(LISTED),
});

const SHALLOW = z.object({
  band: z.string(),
  total: z.number().int(),
  reached_depth: z.number().int(),
  median_drawdown_pct: z.number().nullable(),
  deepest_drawdown_pct: z.number().nullable(),
});

const PAYLOAD = z.object({
  query: z.object({
    drawdown_pct: z.number().nullable(),
    days_since_peak: z.number().int().nullable(),
    window_class: z.enum(["all", "main", "long"]),
    episode_id: z.string().nullable(),
    factors: z.array(FACTOR),
  }),
  n: z.number().int(),
  stats: STATS.nullable(),
  buckets: z.array(z.object({ label: z.string(), count: z.number().int() })),
  pre_state: z.array(PRE_STATE),
  factor_coverage: z.object({
    labelled: z.number().int(),
    total: z.number().int(),
    unlabelled: z.number().int(),
  }),
  factor_reference: z.array(FACTOR_REF),
  concurrent: CONCURRENT.nullable(),
  episodes: z.array(LISTED),
  detail: EPISODE.nullable(),
  shallow: SHALLOW.nullable(),
  caveats: z.array(z.string()),
});

type PreField =
  | "vix_pre_level"
  | "term_spread_10y2y_bp"
  | "policy_rate_chg60bp"
  | "pre_dist_ma200_pct"
  | "credit_baa10y_level"
  | "real10_level";

const PRE_DIMS: readonly { field: PreField; label: string; unit: string }[] = [
  { field: "vix_pre_level", label: "VIX, T-1", unit: "index points" },
  { field: "term_spread_10y2y_bp", label: "10Y minus 2Y spread, T-1", unit: "bp" },
  { field: "policy_rate_chg60bp", label: "policy rate, 60-session change, T-1", unit: "bp" },
  { field: "pre_dist_ma200_pct", label: "QQQ distance from 200-day mean, T-1", unit: "%" },
  { field: "credit_baa10y_level", label: "BAA10Y credit spread, T-1", unit: "pp" },
  { field: "real10_level", label: "10Y real yield, T-1", unit: "%" },
];

const BANDS: readonly { label: string; from: number; to: number | null }[] = [
  { label: "8-10%", from: 8, to: 10 },
  { label: "10-20%", from: 10, to: 20 },
  { label: "20-30%", from: 20, to: 30 },
  { label: ">=30%", from: 30, to: null },
];

// ------------------------------------------------------------------ 数据文件

/** 仓库内的数据集路径；src/tools 与 dist/tools 都在仓库根下两层。 */
function datasetPath(): string {
  const given = process.env[DATASET_ENV]?.trim();
  if (given) return resolve(given);
  return fileURLToPath(new URL("../../learning/episodes/qqq_drawdown_episodes.csv", import.meta.url));
}

/** 逐行解析 CSV（支持带引号的字段）；字段里没有换行。 */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      cells.push(cell);
      cell = "";
    } else cell += ch;
  }
  cells.push(cell);
  return cells;
}

type RawRow = Record<string, string>;

const cache = new Map<string, RawRow[]>();

function readRows(path: string): RawRow[] {
  const cached = cache.get(path);
  if (cached) return cached;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ToolRefusalError(
      `recall_episodes: cannot read the episode dataset at ${path} (${reason}). ` +
        `Put the CSV there or set ${DATASET_ENV} to its path.`,
    );
  }
  const lines = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.trim().length > 0);
  const header = splitCsvLine(lines[0] ?? "").map((name) => name.trim());
  const rows = lines.slice(1).map((line) => {
    const cells = splitCsvLine(line);
    const row: RawRow = {};
    header.forEach((name, index) => {
      row[name] = cells[index] ?? "";
    });
    return row;
  });
  cache.set(path, rows);
  return rows;
}

const numOf = (value: string | undefined): number | null => {
  const text = (value ?? "").trim();
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
};
const intOf = (value: string | undefined): number | null => {
  const parsed = numOf(value);
  return parsed === null ? null : Math.round(parsed);
};
const textOf = (value: string | undefined): string | null => {
  const text = (value ?? "").trim();
  return text ? text : null;
};
const factorOf = (value: string | undefined): Factor | null => {
  const text = (value ?? "").trim();
  return (FACTOR_VALUES as readonly string[]).includes(text) ? (text as Factor) : null;
};

function parseEpisode(row: RawRow): Episode {
  return {
    id: (row.id ?? "").trim(),
    duration_class: (row.duration_class ?? "").trim() === "long" ? "long" : "main",
    peak_date: (row.peak_date ?? "").trim(),
    trough_date: (row.trough_date ?? "").trim(),
    confirm_date: textOf(row.confirm_date),
    full_recovery_date: textOf(row.full_recovery_date),
    max_drawdown_pct: numOf(row.max_drawdown_pct) ?? 0,
    max_single_day_drop_pct: numOf(row.max_single_day_drop_pct),
    max_single_day_drop_date: textOf(row.max_single_day_drop_date),
    days_peak_to_trough: intOf(row.days_peak_to_trough),
    days_to_confirm: intOf(row.days_peak_to_confirm),
    pre_ret_20d_pct: numOf(row.pre_ret_20d_pct),
    pre_ret_60d_pct: numOf(row.pre_ret_60d_pct),
    pre_dist_ma200_pct: numOf(row.pre_dist_ma200_pct),
    policy_rate_level: numOf(row.policy_rate_level),
    policy_rate_chg60bp: numOf(row.policy_rate_chg60bp),
    dgs10_level: numOf(row.dgs10_level),
    dgs10_chg60bp: numOf(row.dgs10_chg60bp),
    dgs2_level: numOf(row.dgs2_level),
    dgs2_chg60bp: numOf(row.dgs2_chg60bp),
    term_spread_10y2y_bp: numOf(row.term_spread_10y2y_bp),
    real10_level: numOf(row.real10_level),
    real10_chg60bp: numOf(row.real10_chg60bp),
    breakeven10_level: numOf(row.breakeven10_level),
    credit_baa10y_level: numOf(row.credit_baa10y_level),
    credit_baa10y_chg60bp: numOf(row.credit_baa10y_chg60bp),
    vix_pre_level: numOf(row.vix_pre_level),
    usdjpy_level: numOf(row.usdjpy_level),
    usdjpy_chg20_pct: numOf(row.usdjpy_chg20_pct),
    vix_peak: numOf(row.vix_peak),
    vix_peak_date: textOf(row.vix_peak_date),
    credit_baa10y_peak: numOf(row.credit_baa10y_peak),
    credit_baa10y_widen_bp: numOf(row.credit_baa10y_widen_bp),
    event_type: textOf(row.event_type),
    occurrence: intOf(row.occurrence),
    attribution: textOf(row.attribution),
    attribution_author: textOf(row.attribution_author),
    written: textOf(row.written),
    ref_driver: textOf(row.ref_driver),
    ref_category: textOf(row.ref_category),
    nature: factorOf(row.nature),
    nature_source: textOf(row.nature_source),
  };
}

function loadEpisodes(): Episode[] {
  return readRows(datasetPath()).map(parseEpisode);
}

type Negative = {
  max_drawdown_pct: number;
  days_peak_to_trough: number | null;
};

function loadNegatives(): Negative[] {
  const path = resolve(dirname(datasetPath()), "qqq_negatives_5to8.csv");
  return readRows(path).map((row) => ({
    max_drawdown_pct: numOf(row.max_drawdown_pct) ?? 0,
    days_peak_to_trough: intOf(row.days_peak_to_trough),
  }));
}

// ------------------------------------------------------------------ 统计

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle] as number;
  return ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
}

const round = (value: number, digits = 2): number => Number(value.toFixed(digits));
const roundOrNull = (value: number | null, digits = 2): number | null =>
  value === null ? null : round(value, digits);

function coverageOf(all: readonly Episode[]): { labelled: number; total: number; unlabelled: number } {
  const labelled = all.filter((episode) => episode.nature !== null).length;
  return { labelled, total: all.length, unlabelled: all.length - labelled };
}

function provenanceFor(all: readonly Episode[]): Provenance {
  const dates = all.flatMap((episode) =>
    MAX_DATE_FIELDS.map((field) => episode[field]).filter((value): value is string => Boolean(value)),
  );
  const asOf = [...dates].sort().at(-1);
  const coverage = coverageOf(all);
  return {
    source: "local static dataset learning/episodes (QQQ adjusted daily + FRED, 1999-2026)",
    subject: "QQQ drawdown episodes, peak-to-trough >= 8%",
    ...(asOf ? { as_of: asOf } : {}),
    notes: [
      `Soft factor labels cover ${coverage.labelled}/${coverage.total} episodes and come from the legacy qqq_drivers ` +
        "taxonomy (kb nature, yaml reference category, era rules); they are not point-in-time verified and " +
        `${coverage.unlabelled} episode(s) are unlabelled. Hard shape fields are computed from prices. A reference set, not a forecast.`,
    ],
  };
}

function caveatsFor(n: number, depth: number | null, coverage: ReturnType<typeof coverageOf>): string[] {
  const caveats: string[] = [];
  if (n === 0) {
    caveats.push(
      "N=0: no QQQ episode in this dataset fell that far; there is no reference set at this depth.",
    );
  } else if (n < 5) {
    caveats.push(
      `N=${n} is a small sample: read these as individual cases, not as a typical outcome or a base rate.`,
    );
  }
  if (depth !== null && depth < ENTRY_DD) {
    caveats.push(
      `Current drawdown ${depth}% is below the dataset's ${ENTRY_DD}% entry line: every episode in the ` +
        `reference set above went on to fall at least ${ENTRY_DD}% (that is how the dataset is defined), ` +
        `so it describes the shape of declines that reached ${ENTRY_DD}%, not every ${depth}% pullback.`,
    );
  }
  if (depth !== null && depth < NEG_FLOOR) {
    caveats.push(
      `Current drawdown ${depth}% is below the ${NEG_FLOOR}% floor of the dataset: declines that stopped ` +
        `before ${NEG_FLOOR}% are not recorded anywhere in it.`,
    );
  }
  caveats.push(
    `Factor (nature) labels are soft reference labels: ${coverage.labelled}/${coverage.total} episodes labelled, ` +
      `${coverage.unlabelled} unlabelled cannot be matched by factor. Quantiles are computed within a nature only ` +
      "and never pooled across natures; concurrent events come only from mixed-labelled episodes and are not " +
      "summed from single factors.",
  );
  return caveats;
}

// ------------------------------------------------------------------ 展示格式

const fmtPct = (value: number | null): string =>
  value === null ? "not available" : `${Number(value.toFixed(2))}%`;
const fmtNum = (value: number | null): string => {
  if (value === null) return "not available";
  return String(Number(value.toFixed(2)));
};
const fmtDays = (value: number | null): string => (value === null ? "not available" : `${value} td`);

function episodeLine(episode: z.output<typeof LISTED>): string {
  const worst =
    episode.max_single_day_drop_pct === null ? "" : `, worst day ${fmtPct(episode.max_single_day_drop_pct)}`;
  const factor = episode.nature === null ? "unlabelled" : episode.nature;
  return (
    `- ${episode.id}  ${episode.peak_date} to ${episode.trough_date}: ${fmtPct(episode.max_drawdown_pct)}` +
    ` in ${fmtDays(episode.days_peak_to_trough)}${worst}, ${episode.duration_class}, factor ${factor}`
  );
}

const preStateText = (value: number | null, unit: string): string => {
  if (value === null) return "not available";
  return unit === "%" || unit === "pp" ? `${fmtNum(value)}${unit}` : `${fmtNum(value)} ${unit}`;
};

export function recallEpisodesTool() {
  return defineTool({
    name: "recall_episodes",
    description:
      "Historical reference set for a QQQ drawdown in progress, retrieved BY FACTOR FIRST. Before calling, " +
      "identify the current core factors from the evidence (news, macro, valuation, price action), then pass " +
      "them in factors; the tool matches historical QQQ episodes (since 1999) carrying those natures, reports " +
      "how many reached at least the current drawdown, and gives per-factor shape distributions, pre-peak macro " +
      "state, a mixed-only concurrent reference and individual episodes. Depth alone is not a similarity: a call " +
      "without factors is refused. Use it only when a QQQ (or Nasdaq-100, using QQQ as proxy) drawdown is " +
      "happening or the user asks how far similar past declines went; not for routine price questions, " +
      "forecasts or other assets. It returns a distribution with its sample size N, never a prediction; factor " +
      "labels are soft reference labels and only cover part of history, which the result states. Pass " +
      "drawdown_pct as a positive percent (9.5 for a 9.5% drop); get that figure from price_history and calc " +
      "rather than estimating. Give episode_id only to open one episode from an earlier result.",
    kind: "compute",
    parallelSafe: true,
    input: z.object({
      factors: z
        .array(FACTOR)
        .min(1)
        .max(4)
        .optional()
        .describe(
          "The core factors identified BEFORE retrieval, 1 to 4 natures. " +
            `${FACTOR_HINT} Required unless episode_id is given: retrieval is factor-first, not by depth alone.`,
        ),
      drawdown_pct: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .describe(
          "Current drawdown from the peak as a positive percent, e.g. 9.5 for 9.5% below the peak. " +
            "Omit only when episode_id is given.",
        ),
      days_since_peak: z
        .number()
        .int()
        .min(0)
        .max(2_000)
        .optional()
        .describe(
          "Trading sessions elapsed since the peak (optional). Lets the tool report how many of the matched " +
            "episodes had already bottomed by this point and how many were still falling.",
        ),
      window_class: z
        .enum(["all", "main", "long"])
        .default("all")
        .describe(
          "Restrict to main episodes (peak to trough within 120 trading days) or long ones (over 120); " +
            "default all.",
        ),
      episode_id: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "An episode id from an earlier result, such as leg-2001-12-06, to read that episode in full.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(20)
        .default(8)
        .describe("How many individual episodes to list per view, nearest depth first (default 8, max 20)."),
    }),
    output: PAYLOAD,
    label: (input) => {
      if (input.episode_id) return input.episode_id;
      const factors = input.factors?.length ? `, ${input.factors.join("+")}` : "";
      const days = input.days_since_peak === undefined ? "" : `, ${input.days_since_peak} td since peak`;
      return `drawdown >= ${input.drawdown_pct ?? "?"}%${factors}${days}`;
    },
    async run({ factors, drawdown_pct, days_since_peak, window_class, episode_id, limit }) {
      const all = loadEpisodes();
      const provenance = provenanceFor(all);
      const coverage = coverageOf(all);

      if (episode_id !== undefined) {
        const found = all.find((episode) => episode.id === episode_id);
        if (!found) {
          throw new ToolRefusalError(
            `recall_episodes: no episode with id "${episode_id}". Ids look like leg-2001-12-06; ` +
              "call recall_episodes with factors and drawdown_pct first and take an id from its list.",
          );
        }
        const payload = {
          query: {
            drawdown_pct: drawdown_pct ?? null,
            days_since_peak: days_since_peak ?? null,
            window_class,
            episode_id,
            factors: factors ?? [],
          },
          n: 1,
          stats: null,
          buckets: [],
          pre_state: [],
          factor_coverage: coverage,
          factor_reference: [],
          concurrent: null,
          episodes: [],
          detail: found,
          shallow: null,
          caveats: [
            "One episode: a single case, not a distribution. Its factor label is a soft reference label, not a verified cause.",
          ],
        };
        return {
          payload,
          provenance,
          summary: `${found.id}: ${fmtPct(found.max_drawdown_pct)}, ${fmtDays(found.days_peak_to_trough)} to trough`,
        };
      }

      if (!factors || factors.length === 0) {
        throw new ToolRefusalError(
          "recall_episodes: identify the current core factors first, then pass them as factors=[...]. " +
            `Retrieval is by factor first, not by depth alone. ${FACTOR_HINT} ` +
            "If you only want one episode's detail, pass episode_id instead.",
        );
      }
      if (drawdown_pct === undefined) {
        throw new ToolRefusalError(
          "recall_episodes: give drawdown_pct (current drawdown from the peak as a positive percent, e.g. 9.5), " +
            "or episode_id to open one episode from an earlier result.",
        );
      }

      const pool = all.filter((episode) => window_class === "all" || episode.duration_class === window_class);
      const matched = pool
        .filter((episode) => Math.abs(episode.max_drawdown_pct) >= drawdown_pct)
        .sort((a, b) => b.max_drawdown_pct - a.max_drawdown_pct || a.peak_date.localeCompare(b.peak_date));
      const n = matched.length;

      const depths = matched.map((episode) => Math.abs(episode.max_drawdown_pct));
      const drawdowns = matched.map((episode) => episode.max_drawdown_pct);
      const toTrough = matched
        .map((episode) => episode.days_peak_to_trough)
        .filter((value): value is number => value !== null);

      const stats =
        n === 0
          ? null
          : {
              median_drawdown_pct: round(median(drawdowns) as number, 2),
              deepest_drawdown_pct: round(Math.min(...drawdowns), 2),
              shallowest_drawdown_pct: round(Math.max(...drawdowns), 2),
              median_days_peak_to_trough: median(toTrough),
              max_days_peak_to_trough: toTrough.length ? Math.max(...toTrough) : null,
              reached: {
                pct_10: depths.filter((depth) => depth >= 10).length,
                pct_20: depths.filter((depth) => depth >= 20).length,
                pct_30: depths.filter((depth) => depth >= 30).length,
              },
              by_now:
                days_since_peak === undefined
                  ? null
                  : (() => {
                      const withDays = matched.filter(
                        (episode): episode is Episode & { days_peak_to_trough: number } =>
                          episode.days_peak_to_trough !== null,
                      );
                      const bottomed = withDays.filter(
                        (episode) => episode.days_peak_to_trough <= days_since_peak,
                      ).length;
                      const falling = withDays.filter(
                        (episode) => episode.days_peak_to_trough > days_since_peak,
                      );
                      return {
                        bottomed,
                        still_falling: falling.length,
                        median_extra_days: median(
                          falling.map((episode) => episode.days_peak_to_trough - days_since_peak),
                        ),
                      };
                    })(),
            };

      const buckets = BANDS.map((band) => ({
        label: band.label,
        count: depths.filter((depth) => depth >= band.from && (band.to === null || depth < band.to)).length,
      })).filter((bucket) => bucket.count > 0);

      const preState = PRE_DIMS.map((dimension) => {
        const values = matched
          .map((episode) => episode[dimension.field])
          .filter((value): value is number => value !== null);
        return {
          field: dimension.field,
          label: dimension.label,
          unit: dimension.unit,
          available: values.length,
          total: n,
          median: median(values) === null ? null : round(median(values) as number, 2),
          min: values.length ? round(Math.min(...values), 2) : null,
          max: values.length ? round(Math.max(...values), 2) : null,
        };
      });

      const toListed = (episode: Episode) => ({
        id: episode.id,
        duration_class: episode.duration_class,
        peak_date: episode.peak_date,
        trough_date: episode.trough_date,
        confirm_date: episode.confirm_date,
        max_drawdown_pct: episode.max_drawdown_pct,
        max_single_day_drop_pct: episode.max_single_day_drop_pct,
        days_peak_to_trough: episode.days_peak_to_trough,
        ref_driver: episode.ref_driver,
        ref_category: episode.ref_category,
        nature: episode.nature,
        nature_source: episode.nature_source,
      });
      const nearestDepthFirst = (episodes: readonly Episode[]) =>
        [...episodes].sort(
          (a, b) => b.max_drawdown_pct - a.max_drawdown_pct || a.peak_date.localeCompare(b.peak_date),
        );

      const factorReference = factors.map((factor) => {
        const episodes = nearestDepthFirst(pool.filter((episode) => episode.nature === factor));
        const reached = episodes.filter((episode) => Math.abs(episode.max_drawdown_pct) >= drawdown_pct);
        const values = episodes.map((episode) => episode.max_drawdown_pct);
        const days = episodes
          .map((episode) => episode.days_peak_to_trough)
          .filter((value): value is number => value !== null);
        return {
          factor,
          label: FACTOR_LABELS[factor],
          n: episodes.length,
          reached_depth: reached.length,
          reached_share_pct: episodes.length ? round((reached.length / episodes.length) * 100, 1) : null,
          median_drawdown_pct: roundOrNull(median(values), 2),
          deepest_drawdown_pct: values.length ? round(Math.min(...values), 2) : null,
          shallowest_drawdown_pct: values.length ? round(Math.max(...values), 2) : null,
          median_days_peak_to_trough: median(days),
          episodes: episodes.slice(0, limit).map(toListed),
        };
      });

      const concurrent = (() => {
        if (factors.length < 2) return null;
        const mixed = nearestDepthFirst(pool.filter((episode) => episode.nature === "mixed"));
        const reached = mixed.filter((episode) => Math.abs(episode.max_drawdown_pct) >= drawdown_pct);
        const values = mixed.map((episode) => episode.max_drawdown_pct);
        return {
          n: mixed.length,
          reached_depth: reached.length,
          median_drawdown_pct: roundOrNull(median(values), 2),
          deepest_drawdown_pct: values.length ? round(Math.min(...values), 2) : null,
          episodes: mixed.slice(0, limit).map(toListed),
        };
      })();

      let shallow: z.output<typeof SHALLOW> | null = null;
      if (drawdown_pct >= NEG_FLOOR && drawdown_pct < ENTRY_DD) {
        const negatives = loadNegatives();
        const reached = negatives.filter((episode) => Math.abs(episode.max_drawdown_pct) >= drawdown_pct);
        const values = reached.map((episode) => episode.max_drawdown_pct);
        shallow = {
          band: `${NEG_FLOOR}-${NEG_CEIL}%`,
          total: negatives.length,
          reached_depth: reached.length,
          median_drawdown_pct: median(values) === null ? null : round(median(values) as number, 2),
          deepest_drawdown_pct: values.length ? round(Math.min(...values), 2) : null,
        };
      }

      const payload = {
        query: {
          drawdown_pct,
          days_since_peak: days_since_peak ?? null,
          window_class,
          episode_id: null,
          factors,
        },
        n,
        stats,
        buckets,
        pre_state: preState,
        factor_coverage: coverage,
        factor_reference: factorReference,
        concurrent,
        episodes: matched.slice(0, limit).map(toListed),
        detail: null,
        shallow,
        caveats: caveatsFor(n, drawdown_pct, coverage),
      };

      const factorBits = factorReference
        .filter((reference) => reference.n > 0)
        .map(
          (reference) =>
            `${reference.factor}: ${reference.reached_depth}/${reference.n} reached >= ${drawdown_pct}%`,
        )
        .join("; ");
      const summary =
        factorBits ||
        (n === 0
          ? `N=0 episodes reached >= ${drawdown_pct}%`
          : `N=${n} reached >= ${drawdown_pct}%, median ${fmtPct(stats?.median_drawdown_pct ?? null)}`);

      return { payload, provenance, summary };
    },
    render(payload, { id, room }) {
      const lines: string[] = [];
      const query = payload.query;
      const coverage = payload.factor_coverage;

      if (payload.detail) {
        const episode = payload.detail;
        lines.push(
          `${episode.id}: QQQ ${episode.duration_class} episode, ${episode.peak_date} to ${episode.trough_date} ` +
            `(${fmtPct(episode.max_drawdown_pct)} in ${fmtDays(episode.days_peak_to_trough)})`,
        );
        lines.push(
          `confirmed ${episode.confirm_date ?? "not yet in the data"}; ` +
            `full recovery ${episode.full_recovery_date ?? "not reached in the data"}`,
        );
        lines.push(
          `worst session: ${fmtPct(episode.max_single_day_drop_pct)}` +
            `${episode.max_single_day_drop_date ? ` on ${episode.max_single_day_drop_date}` : ""}`,
        );
        lines.push(
          `factor: ${episode.nature === null ? "unlabelled" : `${episode.nature} (${FACTOR_LABELS[episode.nature]})`}` +
            `, label source ${episode.nature_source ?? "none"} (soft reference label, not a verified cause); ` +
            `reference tags ${episode.ref_category ?? "none"} / ${episode.ref_driver ?? "none"}`,
        );
        lines.push(
          "pre-peak state (peak date minus 1 session): " +
            `VIX ${fmtNum(episode.vix_pre_level)}, 10Y-2Y ${fmtNum(episode.term_spread_10y2y_bp)} bp, ` +
            `policy rate 60d change ${fmtNum(episode.policy_rate_chg60bp)} bp, ` +
            `QQQ vs 200d ${fmtNum(episode.pre_dist_ma200_pct)}%, ` +
            `QQQ 20d return ${fmtNum(episode.pre_ret_20d_pct)}%, ` +
            `BAA10Y ${fmtNum(episode.credit_baa10y_level)} (60d change ${fmtNum(episode.credit_baa10y_chg60bp)} bp), ` +
            (episode.real10_level === null
              ? "10Y real yield not available (no DFII10 before 2003), breakeven not available"
              : `10Y real yield ${fmtNum(episode.real10_level)}, breakeven ${fmtNum(episode.breakeven10_level)}`) +
            `, USDJPY ${fmtNum(episode.usdjpy_level)}`,
        );
        lines.push(
          `outcome in window: VIX peak ${fmtNum(episode.vix_peak)}` +
            `${episode.vix_peak_date ? ` on ${episode.vix_peak_date}` : ""}, ` +
            `BAA10Y peak ${fmtNum(episode.credit_baa10y_peak)} (widened ${fmtNum(episode.credit_baa10y_widen_bp)} bp)`,
        );
        lines.push(
          "P3 labels event_type, occurrence, attribution: not annotated; second-leg flag: not reported " +
            "(its current dataset definition is always false; pending revision)",
        );
        lines.push("limits:", ...payload.caveats.map((caveat) => `- ${caveat}`));
        return shownOf(lines, room, id ? `ref:${id}.detail` : undefined);
      }

      const depth = query.drawdown_pct ?? 0;
      const days = query.days_since_peak === null ? "" : `, ${query.days_since_peak} trading days since peak`;
      const factorNames = query.factors.map((factor) => `${factor} (${FACTOR_LABELS[factor]})`).join(", ");
      lines.push(
        `current drawdown >= ${depth}% from peak${days}; window: ${query.window_class}; ` +
          `factors identified first: ${factorNames}`,
      );
      lines.push(
        `factor label coverage: ${coverage.labelled}/${coverage.total} episodes labelled, ${coverage.unlabelled} ` +
          "unlabelled (cannot be matched by factor); labels are legacy soft labels, not point-in-time verified",
      );

      const episodeRows: string[] = [];
      lines.push(
        "same-factor reference (one nature per episode; quantiles within a nature only, never pooled across natures):",
      );
      for (const reference of payload.factor_reference) {
        if (reference.n === 0) {
          lines.push(`  ${reference.factor} (${reference.label}): no labelled episode in the dataset`);
          continue;
        }
        lines.push(
          `  ${reference.factor} (${reference.label}): N = ${reference.n} labelled in history; ` +
            `${reference.reached_depth} reached at least ${depth}% ` +
            `(${fmtPct(reference.reached_share_pct)} of them: a historical share, not a probability)`,
        );
        lines.push(
          `    shape: max drawdown median ${fmtPct(reference.median_drawdown_pct)} ` +
            `(deepest ${fmtPct(reference.deepest_drawdown_pct)}, shallowest ${fmtPct(reference.shallowest_drawdown_pct)}); ` +
            `peak to trough median ${fmtDays(reference.median_days_peak_to_trough)}` +
            `${reference.n < 5 ? "; small sample, individual cases only" : ""}`,
        );
        for (const episode of reference.episodes) {
          episodeRows.push(`[${reference.factor}] ${episodeLine(episode)}`);
        }
      }

      if (payload.concurrent) {
        const concurrent = payload.concurrent;
        if (concurrent.n === 0) {
          lines.push(
            "concurrent reference: no mixed-labelled episode in the dataset; single-factor medians are not added " +
              "and concurrent impact is not estimated",
          );
        } else {
          lines.push(
            `concurrent reference: ${query.factors.length} factors given, but each episode carries one nature; ` +
              `only mixed-labelled episodes (any multi-mechanism, not necessarily this exact combination) are ` +
              `concurrent cases: N = ${concurrent.n}, ${concurrent.reached_depth} reached at least ${depth}%, ` +
              `median ${fmtPct(concurrent.median_drawdown_pct)}, deepest ${fmtPct(concurrent.deepest_drawdown_pct)}. ` +
              "Single-factor medians are not added.",
          );
          for (const episode of concurrent.episodes) {
            episodeRows.push(`[mixed] ${episodeLine(episode)}`);
          }
        }
      }

      if (payload.n === 0) {
        lines.push(`all episodes regardless of factor (context only): N = 0 reached at least ${depth}%.`);
        lines.push("limits:", ...payload.caveats.map((caveat) => `- ${caveat}`));
        return shownOf(lines, room, id ? `ref:${id}.episodes` : undefined);
      }

      const stats = payload.stats;
      if (stats) {
        lines.push(
          `all episodes regardless of factor (context only, not a same-factor reference): ` +
            `N = ${payload.n} reached at least ${depth}% (dataset entry line >= ${ENTRY_DD}%, merged consecutive legs)`,
        );
        lines.push(
          `  shape: max drawdown median ${fmtPct(stats.median_drawdown_pct)} ` +
            `(deepest ${fmtPct(stats.deepest_drawdown_pct)}, shallowest ${fmtPct(stats.shallowest_drawdown_pct)}); ` +
            `peak to trough median ${fmtDays(stats.median_days_peak_to_trough)} ` +
            `(longest ${fmtDays(stats.max_days_peak_to_trough)})`,
        );
        lines.push(
          `  among the ${payload.n}: reached >=10% ${stats.reached.pct_10}, >=20% ${stats.reached.pct_20}, ` +
            `>=30% ${stats.reached.pct_30}`,
        );
        if (stats.by_now && query.days_since_peak !== null) {
          lines.push(
            `  at day ${query.days_since_peak}: ${stats.by_now.bottomed} of ${payload.n} had already bottomed by then; ` +
              `${stats.by_now.still_falling} were still falling ` +
              `(median ${fmtDays(stats.by_now.median_extra_days)} more to their trough)`,
          );
        }
        if (payload.buckets.length) {
          lines.push(
            `  depth bands in this set: ${payload.buckets.map((bucket) => `${bucket.label} ${bucket.count}`).join(", ")}`,
          );
        }
      }

      if (payload.pre_state.length) {
        lines.push(
          "pre-peak state over all matched episodes (peak date minus 1 session), median (min to max), coverage:",
        );
        for (const dimension of payload.pre_state) {
          if (dimension.available === 0) {
            lines.push(`  ${dimension.label}: not available (0/${dimension.total})`);
          } else {
            lines.push(
              `  ${dimension.label}: ${preStateText(dimension.median, dimension.unit)} ` +
                `(${fmtNum(dimension.min)} to ${fmtNum(dimension.max)}), n=${dimension.available}/${dimension.total}`,
            );
          }
        }
      }

      if (payload.shallow) {
        const shallow = payload.shallow;
        lines.push(
          `below the ${ENTRY_DD}% line: of the ${shallow.total} episodes whose drawdown stayed in the ` +
            `${shallow.band} band, ${shallow.reached_depth} reached at least ${depth}% ` +
            `(median deepest ${fmtPct(shallow.median_drawdown_pct)}, deepest ${fmtPct(shallow.deepest_drawdown_pct)}); ` +
            "those that stopped short are not in the reference set above",
        );
      }

      for (const episode of payload.episodes) {
        episodeRows.push(`[shape] ${episodeLine(episode)}`);
      }
      const head = [
        ...lines,
        "episodes (listed nearest depth first; per-factor cases cover each factor's whole history):",
      ];
      const tail = ["limits:", ...payload.caveats.map((caveat) => `- ${caveat}`)];
      const shown = shownOf(
        episodeRows,
        roomIn(room, head, tail),
        id ? `ref:${id}.factor_reference` : undefined,
      );
      return [...head, ...shown, ...tail];
    },
  });
}
