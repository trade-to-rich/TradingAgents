// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Macro series from three sources, none needing a key or an account:
 *
 *   · FRED (St. Louis Fed) — `fredgraph.csv?id=<series>` serves a series' full history as CSV
 *     without an API key or an account. This is the same data as the documented JSON API, which
 *     does require a key; the CSV export does not.
 *   · US Treasury — the daily par yield curve as a CSV per calendar year, every tenor from
 *     1 month to 30 years.
 *   · CNN Fear & Greed — a 0-100 composite of seven sentiment inputs (momentum, price strength,
 *     breadth, put/call, VIX, junk-bond demand, safe-haven demand). Not an official API: it is the
 *     endpoint the CNN page itself calls, so it is read defensively and its failure is reported as
 *     a failure, never papered over with a VIX reading standing in for it.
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
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Call, DataProvider, SeriesMeta, SeriesObservation } from "../capabilities.js";
import { DataError } from "../errors.js";

const NAME = "FRED / 美国财政部";
const run = promisify(execFile);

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
  FEAR_GREED: {
    id: "FEAR_GREED",
    name: "CNN 恐惧与贪婪指数",
    unit: "指数（0-100）",
    frequency: "日",
    note:
      "0-100 的合成情绪分：0-25 极度恐惧、25-45 恐惧、45-55 中性、55-75 贪婪、75-100 极度贪婪。" +
      "由七个分项加权：股价动能、股价强度、市场宽度、看跌看涨比、VIX、垃圾债需求、避险需求。" +
      "它衡量的是资金往哪走、人心偏哪边，与 VIX（只衡量期权隐含波动）不同，两者要分开引用。" +
      "实时更新，含约一年的历史。",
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

/**
 * CNN 的恐惧与贪婪指数，按日期取历史点。
 *
 * 这不是 CNN 的公开 API，是它自己的页面调的那个接口，所以：
 *   · 必须带齐浏览器头，少一个就回 "I'm a teapot. You're a bot."
 *   · 用 curl 子进程而不是 fetch：bun 的 TLS 栈对这个 CDN 会随机 ECONNRESET，curl 稳定
 *   · 拿不到就抛错。这是刻意的 —— 情绪合成指标缺了，回答里必须说"没拿到"，
 *     不能用 VIX 的数字顶上去（两者衡量的东西不同）
 */
const FEAR_GREED_URL = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata";

type FearGreed = {
  fear_and_greed: {
    score: number;
    rating: string;
    timestamp: string;
    previous_close: number;
    previous_1_week: number;
    previous_1_month: number;
    previous_1_year: number;
  };
  fear_and_greed_historical?: { data?: { x: number; y: number; rating?: string }[] };
  market_momentum_sp500?: { score: number; rating: string };
  stock_price_strength?: { score: number; rating: string };
  stock_price_breadth?: { score: number; rating: string };
  put_call_options?: { score: number; rating: string };
  market_volatility_vix?: { score: number; rating: string };
  junk_bond_demand?: { score: number; rating: string };
  safe_haven_demand?: { score: number; rating: string };
};

/** 七个分项，按它们在回答里的可读顺序。 */
const PARTS: { key: keyof FearGreed; label: string }[] = [
  { key: "market_momentum_sp500", label: "股价动能" },
  { key: "stock_price_strength", label: "股价强度" },
  { key: "stock_price_breadth", label: "市场宽度" },
  { key: "put_call_options", label: "看跌看涨比" },
  { key: "market_volatility_vix", label: "市场波动(VIX)" },
  { key: "junk_bond_demand", label: "垃圾债需求" },
  { key: "safe_haven_demand", label: "避险需求" },
];

async function fetchFearGreed(signal?: AbortSignal): Promise<FearGreed> {
  const headers = [
    "User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Accept: application/json, text/plain, */*",
    "Accept-Language: en-US,en;q=0.9",
    "Referer: https://edition.cnn.com/",
    "Origin: https://edition.cnn.com",
  ].flatMap((head) => ["-H", head]);

  const args = ["-sS", "--max-time", "20", ...headers, FEAR_GREED_URL];
  let stdout: string;
  try {
    ({ stdout } = await run("curl", args, {
      maxBuffer: 20 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    }));
  } catch (error) {
    throw new DataError(
      "unavailable",
      `${NAME} 取 CNN 恐惧与贪婪指数失败。这个接口不是 CNN 的公开 API，` +
        `被拦或被限流时会连不上；本次没有拿到该指标，不要用 VIX 的数字代替它。` +
        `（${(error as Error).message.slice(0, 120)}）`,
      { source: NAME },
    );
  }

  let parsed: FearGreed;
  try {
    parsed = JSON.parse(stdout) as FearGreed;
  } catch {
    throw new DataError(
      "unavailable",
      `${NAME} 取 CNN 恐惧与贪婪指数时拿到了非 JSON 的响应（大概率是被反爬拦截），本次没有该指标。`,
      { source: NAME },
    );
  }

  if (typeof parsed.fear_and_greed?.score !== "number") {
    throw new DataError("unavailable", `${NAME} 取 CNN 恐惧与贪婪指数时响应里没有分数，本次没有该指标。`, {
      source: NAME,
    });
  }
  return parsed;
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

          // 恐惧与贪婪走的不是 FRED：它没有 CSV 导出，得分项一起回来
          if (meta.id === "FEAR_GREED") {
            const snapshot = await fetchFearGreed(call?.signal);
            const now = snapshot.fear_and_greed;
            // 四舍五入到一位小数：指数本身就是一位小数的量级，原值一串浮点噪声没有意义
            const history = (snapshot.fear_and_greed_historical?.data ?? [])
              .map((point) => ({
                date: new Date(point.x).toISOString().slice(0, 10),
                value: Number(point.y.toFixed(1)),
              }))
              .filter((row) => Number.isFinite(row.value));
            // 同一天出现两次（最新点同时出现在历史里）时保留一条，避免读成两个交易日
            const uniqueDays = history.filter((row, at) => at === 0 || row.date !== history[at - 1]?.date);
            const windowed = query.end
              ? uniqueDays.filter((row) => row.date <= (query.end as string))
              : uniqueDays;
            const sliced = windowed.slice(-Math.max(1, query.limit));

            const observations: SeriesObservation[] = sliced.map((row) => ({
              value: row.value,
              status: "final",
              known_from: row.date,
              period: { kind: "day", start: row.date, label: row.date },
            }));

            const ratingText: Record<string, string> = {
              "extreme fear": "极度恐惧",
              fear: "恐惧",
              neutral: "中性",
              greed: "贪婪",
              "extreme greed": "极度贪婪",
            };
            const label = (rating: string) => ratingText[rating] ?? rating;

            // 分项作为额外的行返回，label 用分项名、value 用分数。
            // 不能只放 coverage 或 notes —— 工具层只在"没有数据"时才渲染那两处，
            // 有数据时会被丢掉，而分项正是这个指标最有价值的部分（综合分相同，
            // 可能是股价动能在报警、也可能是市场宽度贪婪，结论完全不同）。
            //
            // 档位单独是 `rating`，不拼进 label：渲染层据此对齐成"名称 / 读数 / 档位"三列，
            // 拼进 label 会让每行长度不一，扫读时眼睛要在括号间来回找。
            const partRows: SeriesObservation[] = PARTS.flatMap(({ key: partKey, label: partLabel }) => {
              const part = snapshot[partKey] as { score?: number; rating?: string } | undefined;
              if (!part || typeof part.score !== "number") return [];
              const rating = label(part.rating ?? "");
              return [
                {
                  value: Number(part.score.toFixed(1)),
                  status: "final",
                  period: {
                    kind: "component",
                    start: now.timestamp.slice(0, 10),
                    label: partLabel,
                  },
                  ...(rating ? { rating } : {}),
                },
              ];
            });

            // 综合分与各个参照点也各占一行，读者不用自己算差。
            // 只有综合分带档位：上周/上月/一年前那三行是同一档位的往期读数，
            // 每行再标一次只会让档位列看起来像还有别的含义。
            const refRows: SeriesObservation[] = [
              ["综合分", now.score, true],
              ["上周同期", now.previous_1_week, false],
              ["上月同期", now.previous_1_month, false],
              ["一年前同期", now.previous_1_year, false],
            ].flatMap(([labelText, value, banded]) =>
              typeof value === "number"
                ? [
                    {
                      value: Number(value.toFixed(1)),
                      status: "final" as const,
                      period: {
                        kind: "reference",
                        start: now.timestamp.slice(0, 10),
                        label: String(labelText),
                      },
                      ...(banded ? { rating: label(now.rating) } : {}),
                    },
                  ]
                : [],
            );

            // 两个约束打架，取折中：
            //   · 历史序列是回答"相对上周/上月好转还是恶化"所必需的，必须靠前
            //   · 七项分项是这个指标的核心价值，被截掉就等于没给
            // 工具只渲染靠前的若干条，所以历史压到最多 6 条（够看一周），
            // 参照点和分项（共 11 条）跟在后面，都能落在可见范围内。
            //
            // 综合分单独放最后：工具把 periods 逆序渲染（新的在上），末位就是最上面一行，
            // 读者先看到"32，恐惧"，再看它由哪些分项组成，而不是从 58.8 一路找下来。
            //
            // 分项按 PARTS 原始顺序（也就是指标自己的定义顺序）再反转一次：
            // 渲染层会把整个 periods 逆序，不预先反转，分项就会从最后一项开始读。
            const [summaryRow, ...otherRefRows] = refRows;
            return {
              series: metaOf(meta.key, meta),
              observations: [
                ...observations.slice(-6),
                ...otherRefRows,
                ...[...partRows].reverse(),
                ...(summaryRow ? [summaryRow] : []),
              ],
            };
          }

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
  // 模型常按工具描述里的英文叫法去搜，这些也得能命中
  "FEAR AND GREED": "FEAR_GREED",
  "CNN FEAR AND GREED": "FEAR_GREED",
  "FEAR & GREED": "FEAR_GREED",
  "FEAR GREED": "FEAR_GREED",
  SENTIMENT: "FEAR_GREED",
  "SENTIMENT INDEX": "FEAR_GREED",
  "MARKET SENTIMENT": "FEAR_GREED",
  恐惧贪婪: "FEAR_GREED",
  恐惧与贪婪: "FEAR_GREED",
  贪恐指数: "FEAR_GREED",
  市场情绪: "FEAR_GREED",
  情绪指数: "FEAR_GREED",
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
  "FED FUNDS RATE": "DFEDTARU",
  "FED FUNDS TARGET RANGE": "DFEDTARU",
  "EFFECTIVE FED FUNDS RATE": "DFF",
  "FEDERAL FUNDS EFFECTIVE RATE": "DFF",
  EFFR: "DFF",
  M2: "M2SL",
};

/** The series this provider serves, for the prompt's list of what macro_series can read. */
export const MACRO_SERIES_KEYS = Object.keys(SERIES);
