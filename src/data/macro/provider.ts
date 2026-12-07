// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Macro series from two free official sources, no key needed:
 *
 *   · FRED (St. Louis Fed) — `fredgraph.csv?id=<series>` serves a series' full history as CSV
 *     without an API key or an account. This is the same data as the documented JSON API, which
 *     does require a key; the CSV export does not.
 *   · US Treasury — the daily par yield curve as a CSV per calendar year, every tenor from
 *     1 month to 30 years.
 *
 * What this serves, and nothing else: the series a macro read of an index needs (rates, the
 * curve, inflation, employment, the policy rate, volatility). Filings and statements have no
 * counterpart here and are served by no provider in this deployment.
 *
 * Freshness differs by series and is reported, not smoothed over: FRED publishes a daily series
 * like DGS10 the next business day, a monthly one like PAYEMS days after month end. Each
 * observation therefore carries when it became known, and the note says what the latest date
 * means.
 */
import type { Call, DataProvider, SeriesMeta, SeriesObservation } from "../capabilities.js";
import { DataError } from "../errors.js";

const NAME = "FRED / 美国财政部";

/**
 * The series this provider knows, by key. `note` says what the number is and how to read it,
 * because a bare figure like `4.0` means nothing without its unit.
 */
const SERIES: Record<string, { id: string; name: string; unit: string; frequency: string; note: string }> = {
  DGS10: {
    id: "DGS10",
    name: "美国 10 年期国债收益率",
    unit: "百分比（%）",
    frequency: "日",
    note: "10 年期固定期限名义收益率。成长股的定价分母：上行压制估值。",
  },
  DGS2: {
    id: "DGS2",
    name: "美国 2 年期国债收益率",
    unit: "百分比（%）",
    frequency: "日",
    note: "2 年期收益率，最贴近市场对联邦基金利率路径的定价。",
  },
  DGS30: {
    id: "DGS30",
    name: "美国 30 年期国债收益率",
    unit: "百分比（%）",
    frequency: "日",
    note: "30 年期收益率，长端期限溢价与财政风险预期的读数。",
  },
  T10Y2Y: {
    id: "T10Y2Y",
    name: "10 年期与 2 年期利差",
    unit: "百分点（pp）",
    frequency: "日",
    note: "10Y 减 2Y 的期限利差。负值是倒挂，历史上领先衰退；转正（陡峭化）常伴随降息预期。",
  },
  T10Y3M: {
    id: "T10Y3M",
    name: "10 年期与 3 月期利差",
    unit: "百分点（pp）",
    frequency: "日",
    note: "10Y 减 3M。比 10Y-2Y 更贴近银行资金成本，倒挂的衰退信号更受关注。",
  },
  VIXCLS: {
    id: "VIXCLS",
    name: "VIX 恐慌指数",
    unit: "指数点",
    frequency: "日",
    note: "标普 500 隐含波动率，30 天。20 以下平静、20-30 警惕、30 以上恐慌。发布滞后约 1-2 个交易日。",
  },
  DFEDTARU: {
    id: "DFEDTARU",
    name: "联邦基金利率目标上限",
    unit: "百分比（%）",
    frequency: "日",
    note: "FOMC 设定的目标区间上限，即政策利率。",
  },
  DFEDTARL: {
    id: "DFEDTARL",
    name: "联邦基金利率目标下限",
    unit: "百分比（%）",
    frequency: "日",
    note: "FOMC 设定的目标区间下限。",
  },
  PAYEMS: {
    id: "PAYEMS",
    name: "非农就业人数（总量）",
    unit: "千人",
    frequency: "月",
    note: "美国非农部门就业总人数。看的是环比变化（本月减上月），单位千人；该序列会被修订。",
  },
  UNRATE: {
    id: "UNRATE",
    name: "美国失业率",
    unit: "百分比（%）",
    frequency: "月",
    note: " civilian 失业率。",
  },
  CPIAUCSL: {
    id: "CPIAUCSL",
    name: "美国 CPI 指数（季调）",
    unit: "指数（1982-84=100）",
    frequency: "月",
    note: "居民消费价格指数本身，不是同比增速。同比要自己算：(本期/去年同月-1)*100。",
  },
  CPILFESL: {
    id: "CPILFESL",
    name: "美国核心 CPI 指数（季调）",
    unit: "指数（1982-84=100）",
    frequency: "月",
    note: "剔除食品与能源的核心 CPI。Fed 更看这个。同样是指数，不是同比。",
  },
  PCEPILFE: {
    id: "PCEPILFE",
    name: "美国核心 PCE 价格指数",
    unit: "指数（2017=100）",
    frequency: "月",
    note: "Fed 官方的通胀目标口径（核心 PCE 同比 2%）。同样是指数。",
  },
  DFF: {
    id: "DFF",
    name: "联邦基金有效利率",
    unit: "百分比（%）",
    frequency: "日",
    note: "实际成交的隔夜联邦基金利率，贴着目标区间走。",
  },
  M2SL: {
    id: "M2SL",
    name: "美国 M2 货币供应量",
    unit: "十亿美元",
    frequency: "月",
    note: "广义货币存量。同比增速反映流动性环境。",
  },
};

/** A series' observations as FRED's CSV gives them: one `date,value` per line. */
function parseCsv(text: string): { date: string; value: number | null }[] {
  const out: { date: string; value: number | null }[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("observation_date") || trimmed.startsWith("DATE")) continue;
    const [rawDate, rawValue] = trimmed.split(",");
    if (!rawDate || !rawValue) continue;
    // FRED writes a missing observation as "." rather than an empty field
    const value = rawValue.trim() === "." || rawValue.trim() === "" ? null : Number(rawValue);
    out.push({ date: rawDate.trim(), value: Number.isFinite(value as number) ? (value as number) : null });
  }
  // FRED writes oldest first for fredgraph.csv; keep that, callers take the tail
  return out;
}

/** One cached fetch per series per process: a run asks for rates several times. */
const cache = new Map<string, { at: number; rows: { date: string; value: number | null }[] }>();
const TTL_MS = 10 * 60 * 1000;

async function fetchSeries(
  id: string,
  signal?: AbortSignal,
): Promise<{ date: string; value: number | null }[]> {
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.rows;

  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(id)}`;
  let text: string;
  try {
    // 不加 User-Agent：带自定义 UA 时 fredgraph 的连接不返回（实测挂死到超时），
    // 用运行时默认头的请求 3 秒内正常返回。
    const response = await fetch(url, signal ? { signal } : {});
    if (!response.ok) {
      throw new DataError("unavailable", `${NAME} 返回 HTTP ${response.status}（序列 ${id}）`, {
        source: NAME,
      });
    }
    text = await response.text();
  } catch (error) {
    if (error instanceof DataError) throw error;
    throw new DataError("unavailable", `${NAME} 请求失败（序列 ${id}）：${(error as Error).message}`, {
      source: NAME,
    });
  }

  const rows = parseCsv(text);
  if (rows.length === 0) {
    throw new DataError("no_data", `${NAME} 的序列 ${id} 没有数据`, { source: NAME });
  }
  cache.set(id, { at: Date.now(), rows });
  return rows;
}

/** The key a caller used, resolved to the series this provider knows. */
function seriesOf(key: string) {
  const wanted = key.trim().toUpperCase();
  const found = SERIES[wanted];
  if (!found) {
    const known = Object.keys(SERIES).join(", ");
    throw new DataError("invalid", `${NAME} 不认识序列 "${key}"。可用的有：${known}`, { source: NAME });
  }
  return { key: wanted, ...found };
}

export function macroProvider(): DataProvider {
  return {
    name: NAME,
    capabilities: {
      macroSeries: {
        // A fixed catalogue: these are the series a macro read of an index needs, and FRED's
        // search would return hundreds this deployment does not promise to read correctly.
        search: async (query: string) => {
          const needle = query.trim().toLowerCase();
          // 工具层只认"名称或 key 完全一致"（且把 key 比对写成大小写敏感），所以查询词
          // 本身就是本 provider 的某个 key 时，直接按它回一条，省掉一次"列出候选再选"的往返。
          const direct = SERIES[query.trim().toUpperCase()];
          if (direct) {
            return [{ ...metaOf(query.trim().toUpperCase(), direct), name: query.trim() }];
          }
          // 常用叫法（VIX、非农、10年期）走别名
          const aliased = ALIASES[query.trim().toUpperCase()] ?? ALIASES[query.trim()];
          if (aliased && SERIES[aliased]) {
            const meta = SERIES[aliased];
            return [{ ...metaOf(aliased, meta), name: query.trim() }];
          }
          const matches = Object.entries(SERIES)
            .filter(
              ([key, meta]) =>
                key.toLowerCase().includes(needle) ||
                meta.name.includes(query.trim()) ||
                meta.note.toLowerCase().includes(needle),
            )
            .map(([key, meta]) => metaOf(key, meta));
          return matches;
        },

        observations: async (key: string, query: { limit: number; end?: string }, call?: Call) => {
          const meta = seriesOf(key);
          const rows = await fetchSeries(meta.id, call?.signal);

          // `end` narrows the window; the series is oldest first, so take the tail
          const windowed = query.end ? rows.filter((row) => row.date <= (query.end as string)) : rows;
          const sliced = windowed.slice(-Math.max(1, query.limit));

          const observations: SeriesObservation[] = sliced.map((row) => ({
            value: row.value,
            // FRED's market series are final once published; monthly statistics get revised, and
            // the note on the series says so rather than claiming a vintage this source does not give.
            status: row.value === null ? "missing" : "final",
            known_from: row.date,
            period: { kind: meta.frequency === "月" ? "month" : "day", start: row.date, label: row.date },
          }));

          return {
            series: metaOf(meta.key, meta),
            observations,
          };
        },
      },
    },
  };
}

/** A series' description, in the shape the capability asks for. */
function metaOf(key: string, meta: { name: string; unit: string; frequency: string }): SeriesMeta {
  return {
    key,
    name: meta.name,
    frequency: meta.frequency,
    seasonal_adjustment: null,
    unit: { kind: meta.unit },
    as_published: { unit: meta.unit, frequency: meta.frequency, seasonal_adjustment: null },
  };
}

/**
 * 常见叫法到序列键的别名。
 *
 * 工具的 search 只在"名称或 key 完全一致"时才直接选中，否则把它当歧义让模型再选一次。
 * 用户和模型都习惯说 "VIX"、"10 年期"、"非农"，这些不是 key 也不是完整名称，
 * 所以在这里补上别名的精确匹配，省掉一次往返。
 */
const ALIASES: Record<string, string> = {
  VIX: "VIXCLS",
  恐慌指数: "VIXCLS",
  波动率指数: "VIXCLS",
  "10Y": "DGS10",
  "10年期": "DGS10",
  十年期: "DGS10",
  "2Y": "DGS2",
  "2年期": "DGS2",
  两年期: "DGS2",
  "30Y": "DGS30",
  "30年期": "DGS30",
  利差: "T10Y2Y",
  期限利差: "T10Y2Y",
  非农: "PAYEMS",
  非农就业: "PAYEMS",
  失业率: "UNRATE",
  CPI: "CPIAUCSL",
  通胀: "CPIAUCSL",
  核心CPI: "CPILFESL",
  核心PCE: "PCEPILFE",
  联邦基金利率: "DFEDTARU",
  政策利率: "DFEDTARU",
  加息: "DFEDTARU",
  M2: "M2SL",
};

/** The series this provider serves, for the prompt's list of what macro_series can read. */
export const MACRO_SERIES_KEYS = Object.keys(SERIES);
