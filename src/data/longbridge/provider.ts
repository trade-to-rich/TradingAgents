// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Longbridge (长桥) as a provider: quotes, daily price history, and per-symbol news. It serves
 * mainland-China reachable endpoints and needs only an app key / secret / access token, so no
 * foreign service is involved.
 *
 * Listings: Longbridge spells US tickers with a `.US` suffix (`QQQ.US`). A bare ticker is taken to
 * be a US listing, which is what this deployment researches.
 *
 * Coverage vs the Tauric provider this replaces: quotes, daily bars, and news are served here.
 * Filings (SEC originals), research syntheses, macro series and cross-sectional statements have no
 * Longbridge counterpart and are offered by no provider in this deployment.
 */
import { errorText } from "../../contracts/index.js";
import type { Call, DailyBars, DataProvider, Quote } from "../capabilities.js";
import { DataError } from "../errors.js";

const NAME = "长桥";

/** A decimal the SDK returns as `Decimal`, as a number; `null` when absent or not numeric. */
function num(value: { toString(): string } | string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(typeof value === "number" ? value : value.toString());
  return Number.isFinite(n) ? n : null;
}

/** `QQQ` -> `QQQ.US`; a symbol that already carries a market suffix is left alone. */
export function longbridgeSymbol(symbol: string): string {
  return /\.(US|HK|SH|SZ)$/i.test(symbol) ? symbol.toUpperCase() : `${symbol.toUpperCase()}.US`;
}

/** The date a moment falls on, in UTC (close enough for daily session dates). */
function isoDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** What this provider needs from the SDK, kept structural so tests can stand in for it. */
export type LongbridgeQuoteContext = {
  quote(symbols: string[]): Promise<readonly LongbridgeQuote[]>;
  historyCandlesticksByDate(
    symbol: string,
    period: unknown,
    adjustType: unknown,
    start: unknown,
    end: unknown,
    tradeSessions: unknown,
  ): Promise<readonly LongbridgeCandle[]>;
};

export type LongbridgeContentContext = {
  news(symbol: string): Promise<readonly LongbridgeNewsItem[]>;
};

type Decimalish = { toString(): string } | string | number | null | undefined;

export type LongbridgeQuote = {
  lastDone?: Decimalish;
  prevClose?: Decimalish;
  open?: Decimalish;
  high?: Decimalish;
  low?: Decimalish;
  volume?: number | null;
  timestamp?: Date | null;
  /** The SDK's `TradeStatus` enum: 0 normal, 1 halted, 2 delisted, ... */
  tradeStatus?: number | string | null;
};

export type LongbridgeCandle = {
  timestamp?: Date | null;
  open?: Decimalish;
  high?: Decimalish;
  low?: Decimalish;
  close?: Decimalish;
  volume?: number | null;
};

export type LongbridgeNewsItem = {
  id?: string | null;
  title?: string | null;
  description?: string | null;
  url?: string | null;
  /** An ISO 8601 timestamp, as the SDK returns it (`2026-12-04T14:40:37+00:00`). */
  publishedAt?: string | null;
};

export type LongbridgeContexts = {
  quote: () => Promise<LongbridgeQuoteContext>;
  content: () => Promise<LongbridgeContentContext>;
  /** The SDK's `Period` and `AdjustType` enums, and its date type. */
  enums: () => Promise<{
    Period: { Day: unknown; Min_60: unknown; Min_15: unknown };
    AdjustType: { NoAdjust: unknown };
    NaiveDate: new (year: number, month: number, day: number) => unknown;
    TradeSessions: { All: number };
  }>;
};

/** A trading status as the SDK's enum, in words; an unknown code is shown as it came. */
function tradeStatusName(status: number | string | null | undefined): string | null {
  if (status === null || status === undefined) return null;
  const names: Record<number, string> = {
    0: "normal",
    1: "halted",
    2: "delisted",
    3: "fuse",
    4: "prepare_list",
    5: "code_moved",
    6: "to_be_opened",
    7: "split_stock_halts",
    8: "expired",
  };
  const code = typeof status === "number" ? status : Number(status);
  return names[code] ?? String(status);
}

/** When an article was published: an ISO string as the SDK sends it, or a unix-seconds string. */
function publishedAtOf(value: string | null | undefined): string | null {
  if (!value) return null;
  // A bare number means unix seconds; anything else is parsed as a date.
  const when = /^\d+$/.test(value) ? new Date(Number(value) * 1000) : new Date(value);
  return Number.isNaN(when.getTime()) ? null : when.toISOString();
}

/** The first sentence of a summary, for a headline the source left empty. */
function firstSentence(text: string | null | undefined): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const end = trimmed.search(/[.。!?！？]\s/);
  const sentence = end > 0 ? trimmed.slice(0, end + 1) : trimmed;
  return sentence.length > 120 ? `${sentence.slice(0, 117)}…` : sentence;
}

/** One Longbridge quote, in this app's shape. */
function toQuote(answer: LongbridgeQuote): Quote {
  const price = num(answer.lastDone);
  const previous = num(answer.prevClose);
  return {
    instrument: { key: null, name: null, currency: "USD" },
    quote_kind: "last",
    price,
    price_basis: "unadjusted",
    price_time: answer.timestamp ? answer.timestamp.toISOString() : null,
    stale: null,
    session_date: answer.timestamp ? isoDate(answer.timestamp) : null,
    market_state: tradeStatusName(answer.tradeStatus),
    previous_close: previous,
    change: price !== null && previous !== null ? Number((price - previous).toFixed(6)) : null,
    change_percent:
      price !== null && previous !== null && previous !== 0
        ? Number((((price - previous) / previous) * 100).toFixed(4))
        : null,
    change_basis: "previous_close",
    day: {
      open: num(answer.open),
      high: num(answer.high),
      low: num(answer.low),
      close: price,
      volume: answer.volume ?? null,
    },
    range_52w: null,
  };
}

export function longbridgeProvider(contexts: LongbridgeContexts): DataProvider {
  /** Run one call, turning failures into the error kinds the rest of the app reasons about. */
  // 长桥对行情接口限频：两次调用间隔至少 20ms（code=429003），每秒不超过 10 次。
  // 模型会并行发起多个工具调用，不加约束必然撞上，所以所有请求排成一队、间隔 30ms。
  const GAP_MS = 30;
  let tail: Promise<unknown> = Promise.resolve();
  const paced = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, GAP_MS));
      return work();
    });
    // 一队排下去，前一个失败也不能卡住后面
    tail = next.catch(() => undefined);
    return next;
  };

  const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await paced(work);
    } catch (error) {
      const text = errorText(error);
      if (/token invalid|401004|\b401\b/i.test(text)) {
        throw new DataError("invalid", `${NAME} 的 access token 无效或已过期（请在长桥开发者后台重新获取）`, {
          source: NAME,
        });
      }
      if (/429003|429/.test(text)) {
        throw new DataError(
          "rate_limited",
          `${NAME} 限频：${text}（已排队，间隔 30ms；持续出现说明并发更高）`,
          {
            source: NAME,
          },
        );
      }
      throw new DataError("unavailable", `${NAME} 请求失败：${text}`, { source: NAME });
    }
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: (instrument: string, _call?: Call) =>
          guarded(async () => {
            const wanted = longbridgeSymbol(instrument);
            const ctx = await contexts.quote();
            const answers = await ctx.quote([wanted]);
            const answer = answers[0];
            if (!answer) {
              throw new DataError("no_data", `${NAME} 没有 ${wanted} 的报价`, { source: NAME });
            }
            return toQuote(answer);
          }),

        many: (symbols: readonly string[], _call?: Call) =>
          guarded(async () => {
            const wanted = symbols.map(longbridgeSymbol);
            const ctx = await contexts.quote();
            const answers = await ctx.quote(wanted);
            // The SDK answers in the order asked, so each answer pairs with its symbol by index.
            const quotes = answers.map((answer, at) => ({
              instrument: wanted[at] ?? longbridgeSymbol(""),
              quote: toQuote(answer),
            }));
            return { quotes, errors: [] };
          }),
      },

      priceHistory: {
        daily: (instrument: string, window: { from: string; to: string }, _call?: Call) =>
          guarded(async () => {
            const symbol = longbridgeSymbol(instrument);
            const ctx = await contexts.quote();
            const { Period, AdjustType, NaiveDate, TradeSessions } = await contexts.enums();
            // The SDK takes its own date type, not a JavaScript Date.
            const day = (iso: string) => {
              const [year, month, date] = iso.split("-").map(Number);
              return new NaiveDate(year as number, month as number, date as number);
            };
            const candles = await ctx.historyCandlesticksByDate(
              symbol,
              Period.Day,
              AdjustType.NoAdjust,
              day(window.from),
              day(window.to),
              TradeSessions.All,
            );
            const bars = candles
              .filter((candle) => candle.timestamp instanceof Date)
              .map((candle) => ({
                date: isoDate(candle.timestamp as Date),
                open: num(candle.open),
                high: num(candle.high),
                low: num(candle.low),
                close: num(candle.close),
                volume: candle.volume ?? null,
                revision: "final" as const,
              }));
            const answer: DailyBars = {
              instrument: null,
              price_basis: "unadjusted（未复权）",
              bars,
              coverage: {
                from: bars.at(0)?.date ?? null,
                through: bars.at(-1)?.date ?? null,
                complete: bars.length > 0,
                missing_sessions: 0,
                ...(bars.length === 0 ? { complete_reason: "insufficient_history" } : {}),
              },
              earlier_end: null,
            };
            return answer;
          }),

        intraday: (
          symbol: string,
          query: { interval: "15m" | "1h"; start: string; limit: number },
          _call?: Call,
        ) =>
          guarded(async () => {
            const wanted = longbridgeSymbol(symbol);
            const ctx = await contexts.quote();
            const { Period, AdjustType, NaiveDate, TradeSessions } = await contexts.enums();
            const period = query.interval === "1h" ? Period.Min_60 : Period.Min_15;
            const day = (iso: string) => {
              const [year, month, date] = iso.split("-").map(Number);
              return new NaiveDate(year as number, month as number, date as number);
            };
            const today = new Date();
            const candles = await ctx.historyCandlesticksByDate(
              wanted,
              period,
              AdjustType.NoAdjust,
              day(query.start.slice(0, 10)),
              day(today.toISOString().slice(0, 10)),
              TradeSessions.All,
            );
            // 取最新的 limit 根，按时间升序返回
            const bars = candles
              .filter((candle) => candle.timestamp instanceof Date)
              .slice(-query.limit)
              .map((candle) => ({
                start: (candle.timestamp as Date).toISOString(),
                date: isoDate(candle.timestamp as Date),
                open: num(candle.open),
                high: num(candle.high),
                low: num(candle.low),
                close: num(candle.close),
                volume: candle.volume ?? null,
                revision: "final" as const,
              }));
            return {
              instrument: null,
              price_basis: "unadjusted（未复权）",
              bars,
              missing_sessions: 0,
              incomplete_because: null,
              history_from: bars.at(0)?.date ?? null,
              earlier_end: null,
            };
          }),
      },

      news: {
        articles: (query: { symbol?: string; query?: string; limit: number }, _call?: Call) =>
          guarded(async () => {
            // Longbridge's news endpoint is per-symbol, so a market-wide query has no answer here.
            const ctx = await contexts.content();
            // 长桥的新闻接口只按标的返回，没有关键词检索。有关键词时，取该标的（没指定就用
            // 本部署关注的指数）的新闻，再在标题和摘要里筛 —— 比直接报错让模型重试有用。
            const symbol = longbridgeSymbol(query.symbol ?? "QQQ");
            const raw = await ctx.news(symbol);
            const needles = (query.query ?? "")
              .toLowerCase()
              .split(/\s+/)
              .filter((word) => word.length >= 2);
            const narrowed =
              needles.length === 0
                ? raw
                : raw.filter((item) => {
                    const haystack = `${item.title ?? ""} ${item.description ?? ""}`.toLowerCase();
                    return needles.some((word) => haystack.includes(word));
                  });
            // 长桥的新闻以中文为主，英文关键词常常一条也匹配不到。空结果比不筛更糟
            // （读者会以为没新闻），所以匹配不到时退回未筛选的列表，让模型自己看标题判断。
            const matched = narrowed.length > 0 ? narrowed : raw;
            return {
              articles: matched.slice(0, query.limit).map((item) => ({
                id: String(item.id ?? ""),
                title: item.title?.trim() ? item.title : firstSentence(item.description),
                publisher: NAME,
                url: item.url ?? null,
                published_at: publishedAtOf(item.publishedAt),
                annotations: { summary: item.description ?? null },
              })),
            };
          }),

        // Longbridge gives a headline and a summary, not the article's points, figures or quotes.
        // Rather than refuse (which costs the model a wasted step and loses the summary), answer
        // with what it has and leave the structured parts empty: an empty list says "not extracted",
        // which the reader can weigh, and is true.
        article: (id: string, _call?: Call) =>
          guarded(async () => {
            const ctx = await contexts.content();
            // The news feed is per symbol and there is no lookup by id, so ask the markets this
            // deployment covers and pick the one that matches.
            for (const symbol of ["QQQ.US", "SPY.US"]) {
              const items = await ctx.news(symbol);
              const hit = items.find((item) => String(item.id ?? "") === id);
              if (hit) {
                return {
                  id: String(hit.id ?? id),
                  title: hit.title?.trim() ? hit.title : firstSentence(hit.description),
                  publisher: NAME,
                  url: hit.url ?? null,
                  published_at: publishedAtOf(hit.publishedAt),
                  annotations: { summary: hit.description ?? null },
                  available_at: publishedAtOf(hit.publishedAt),
                  time_kind: "published",
                  word_count: hit.description ? hit.description.length : null,
                  topics: [],
                  instruments: [symbol],
                  events: [],
                  figures: [],
                  quotations: [],
                  /** The source gives no full text, so the summary is all there is. */
                  notes: ["长桥只提供标题与摘要，没有全文；事件、数字与引用无法抽取"],
                };
              }
            }
            throw new DataError("no_data", `${NAME} 找不到编号为 ${id} 的新闻`, { source: NAME });
          }),
      },
    },
  };
}
