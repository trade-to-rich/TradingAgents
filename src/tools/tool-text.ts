// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 数据工具写文本给模型时的三条规矩：
 *
 * 1. 一行说清标的（是什么、什么市场的）。
 * 2. 每行要么完整显示，要么整行不显示——绝不把一行从中间截断。
 *    为什么：行情行是「日期,开,高,低,收,量」，截一半会连「最后一个数字是量还是收」都分不清。
 *    宁可少一行，不能给半行。
 * 3. 被隐去的值要有说明（为什么没有、可以去哪拿），不能留空白让模型以为是 0。
 */

import { z } from "zod";
import { isCalendarDate, message } from "../contracts/index.js";
import type { FieldStates, Instrument, Succession } from "../data/capabilities.js";
import { instrumentKey, isInstrumentKey, parseInstrument } from "../data/instrument-key.js";
import type { Provenance } from "./tool.js";

/** A control character: C0, DEL, C1, or a Unicode line or paragraph separator. */
function control(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}

/**
 * 把外部来源写的文本压成一行：换行和其他控制字符换成空格。
 *
 * 为什么必须压：如果一段新闻标题里带换行，它就会在时间线上变成两行，
 * 看起来像工具自己写的翻页提示或小标题。压缩后它永远只能是某一行的内容，
 * 无法伪装成结构。这是防注入在文本层的做法。
 */
export function oneLine(text: string): string {
  let out = "";
  for (const character of text) {
    if (!control(character)) out += character;
    else if (!out.endsWith(" ")) out += " ";
  }
  return out.trim();
}

/** Text a source wrote, over several lines, each indented under the line that names it. */
export function indented(text: string, indent = "  "): string {
  return text
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map(
      (line) =>
        `${indent}${[...line].map((character) => (control(character) && character !== "\t" ? " " : character)).join("")}`,
    )
    .join("\n");
}

/** A date as YYYY-MM-DD, on the calendar. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "a date as YYYY-MM-DD")
  .refine(isCalendarDate, "a day on the calendar");

/**
 * 规范一个标的的写法：美股代码、MIC:SYMBOL 形式，或 find_instrument 给出的带类型 key。
 *
 * 规则：带类型的 key 保留原拼写（系列 key 是小写）；裸代码统一转大写。
 * 为什么要分开：裸代码（qqq）大小写不该影响结果；但带类型的 key 是内部标识，
 * 改了大小写就找不到了。
 */
export const instrument = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9.:_/-]{1,80}$/, "a ticker such as AAPL, or an instrument key such as fx:EURUSD")
  .refine(
    isInstrumentKey,
    "a ticker such as AAPL, or a key as find_instrument gives it (fx:EURUSD, crypto:BTC-USDT)",
  )
  .describe(
    "A US ticker such as AAPL, or an instrument key from find_instrument: future:XNYM:CL, fx:EURUSD, crypto:BTC-USDT, series:us.equity_index.sp500",
  )
  .transform((value) => {
    // A bare ticker stays a ticker; a typed key is written as answers name it.
    const parsed = parseInstrument(value);
    return parsed.kind === "security" && !/^security:/i.test(value) ? parsed.id : instrumentKey(parsed);
  });

/** 按 API 的拼法给出代码；如果传进来的是带类型的 key（"security:AAPL"），会解读出它的代码部分。 */
export const symbol = z
  .string()
  .trim()
  .transform((value) => value.replace(/^security:/i, ""))
  .pipe(z.string().regex(/^[A-Za-z0-9.:-]{1,32}$/, "a ticker such as AAPL, or MIC:SYMBOL"))
  .describe("A US ticker such as AAPL, or MIC:SYMBOL such as XNAS:AAPL when a ticker is ambiguous")
  .transform((value) => value.toUpperCase());

/** 标的的完整描述，形如 "Apple Inc. (security:AAPL, XNAS, USD)"；已退市时再附上它的状态。 */
export function instrumentLine(instrument: Instrument | null | undefined): string {
  if (!instrument) return "an instrument the source did not describe";
  // Prices quoted in a minor unit (pence) say so, or they would read a hundred times too large.
  const currency =
    instrument.currency && typeof instrument.price_scale === "number" && instrument.price_scale !== 1
      ? `${instrument.currency}, prices in units of ${instrument.price_scale} ${instrument.currency}`
      : instrument.currency;
  const details = [instrument.key, instrument.venue, currency].filter(Boolean).join(", ");
  const state = instrument.listing?.state;
  const lifecycle =
    state && state !== "listed"
      ? `; ${state}${instrument.listing?.delisted_at ? ` since ${instrument.listing.delisted_at}` : ""}`
      : "";
  return `${oneLine(instrument.name ?? instrument.key ?? "?")} (${oneLine(details)}${lifecycle})`;
}

/** 说明某条记录没有提供什么、或者有什么限制，以及原因（形如 "volume: temporarily_unavailable, ask later"）。 */
export function fieldNotes(states: FieldStates): string {
  const entries = Object.entries(states ?? {}).filter(([, state]) => state?.reason);
  if (!entries.length) return "";
  return entries
    .map(([field, state]) =>
      oneLine(
        `${field}: ${state?.reason}${state?.retry ? `, ${RETRY_WORDS[state.retry] ?? state.retry}` : ""}`,
      ),
    )
    .join("; ");
}

/**
 * 一家公司的申报历史跨越过哪些主体（发生过合并、更名、重组时会有多个申报方）。
 *
 * 输出三件事：申报方清单（当前的排第一）、哪些申报方的文件可能不全、
 * 以及数据源从哪儿开始追不到更早的记录。
 * 为什么重要：只看当前主体会漏掉历史文件，而历史风险因素往往就在那些文件里。
 */
export function successionNotes(succession: Succession): string[] {
  const { registrants, stopsAt } = succession;
  const filers =
    registrants.length > 1
      ? [
          oneLine(
            `filers: ${registrants
              .map((filer) =>
                filer.succeeded_on === undefined
                  ? `CIK ${filer.cik} (current)`
                  : `CIK ${filer.cik} (predecessor${filer.succeeded_on ? `, until ${filer.succeeded_on}` : ""})`,
              )
              .join("; ")}`,
          ),
        ]
      : [];
  const coverage = registrants
    .filter((filer) => filer.complete !== true)
    .map((filer) =>
      oneLine(
        `filer ${filer.cik}: ${filer.complete === false ? "coverage incomplete" : "coverage not known"}${filer.complete_reason ? ` (${filer.complete_reason})` : ""}`,
      ),
    );
  const stops = stopsAt.length
    ? [
        oneLine(
          `history before CIK ${stopsAt.join(", ")} is not linked by the source, so any earlier predecessor's filings are not included`,
        ),
      ]
    : [];
  return [...filers, ...coverage, ...stops];
}

/** 数据源给的「什么时候再来」的建议，翻译成读这条说明的人能照做的意思。 */
const RETRY_WORDS: Record<string, string> = {
  later: "may change if asked later",
  never: "settled",
  change_request: "another request may serve it",
};

/**
 * 按人扫一眼就能读的方式写数字：万亿级用紧凑写法（1.93T），
 * 其余两位小数带千分位，很小的数保留三位有效数字。
 *
 * 只用于摘要和界面。结果本身仍保留精确值——显示格式不该污染后续计算。
 */
export function displayNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const size = Math.abs(value);
  if (size >= 1e9)
    return new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 }).format(value);
  if (size >= 1 || size === 0) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return String(Number(value.toPrecision(3)));
}

/**
 * 百分比按人阅读的习惯写，小数位固定，让一列数字对齐：
 * - 涨跌幅或收益率（变化量）：一位小数（"-14.0%"、"+2.4%"、"51.1%"）。
 * - 利率或收益率的水平值：两位小数（"4.34%"）。
 * - signed：给正数补上加号。
 *
 * 为什么位宽分两套：涨跌幅看的是量级（一位小数够），利率看的是基点（两位才够）。
 * 统一位宽会让其中一边失去信息。
 */
export function displayPercent(
  value: number,
  { signed = false, level = false }: { signed?: boolean; level?: boolean } = {},
): string {
  if (!Number.isFinite(value)) return String(value);
  const digits = level ? 2 : 1;
  const text = value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  // Rounded to nothing, a value has no sign.
  const zero = Number(text.replaceAll(",", "")) === 0;
  const shown = zero ? text.replace(/^-/, "") : text;
  return `${signed && !zero && value > 0 ? "+" : ""}${shown}%`;
}

/** 带千分位的数字，原样给出不做舍入；空值写成 "no value"。 */
export function amount(value: number | null | undefined): string {
  if (value === null || value === undefined) return "no value";
  return value.toLocaleString("en-US", { maximumFractionDigits: 20 });
}

/** 按给定顺序（最重要的在前）数一下，有多少行能整行装进 room 个字符。 */
export function fitting(rows: readonly string[], room: number): number {
  let used = 0;
  let count = 0;
  for (const row of rows) {
    if (used + row.length + 1 > room) break;
    used += row.length + 1;
    count++;
  }
  return count;
}

/**
 * 在 room 个字符内能放下的行，整行、按顺序（最重要的在前）。
 *
 * 放不下时最后补一行，说明「显示了多少、全部在哪」（rest 形如 {"ref":"e4","path":"articles"}）。
 * 关键在「整行」：只放完整行，剩下的用一句说明代替，而不是把最后一行切一半。
 */
export function shownOf(rows: readonly string[], room: number, rest?: string): string[] {
  if (fitting(rows, room) === rows.length) return [...rows];
  const note = (shown: number) =>
    `(${shown} of ${rows.length} shown${rest ? `; every one is in ${rest}` : ""})`;
  const kept = fitting(rows, room - note(rows.length).length - 1);
  return [...rows.slice(0, kept), note(kept)];
}

/** 固定那几行写完之后，留给数据行多少字符。 */
export function roomIn(room: number, ...fixed: string[][]): number {
  return room - fixed.flat().join("\n").length - 1;
}

/** 一个有来源的答案的出身：谁给的、在它之前谁失败了、有哪些提示、它描述的是什么。 */
export function provenanceOf(
  answer: { source: string; after: readonly string[]; notes: readonly string[]; syncs?: true },
  about: {
    [K in Exclude<keyof Provenance, "source" | "after" | "notes" | "syncs">]?:
      | Provenance[K]
      | null
      | undefined;
  } = {},
): Provenance {
  return {
    source: answer.source,
    ...(answer.after.length ? { after: [...answer.after] } : {}),
    ...(answer.notes.length ? { notes: [...answer.notes] } : {}),
    ...(answer.syncs ? { syncs: true as const } : {}),
    ...Object.fromEntries(Object.entries(about).filter(([, value]) => value !== undefined && value !== null)),
  };
}

/** 答案的来源，按时间线显示的样子：主源，以及之前失败过的那些。 */
export function sourceOf(answer: { source: string; after?: readonly string[] | undefined }): string {
  return answer.after?.length
    ? message("data.sourceAfter", { source: answer.source, failed: answer.after.join(", ") })
    : answer.source;
}

/** 把 text 压到 chars 个字符内，按人眼看到的字符切开（绝不切在字符内部），末尾用省略号。 */
export function shortened(text: string, chars: number): string {
  if (text.length <= chars) return text;
  let out = "";
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (out.length + segment.length > chars - 1) break;
    out += segment;
  }
  return `${out}…`;
}
