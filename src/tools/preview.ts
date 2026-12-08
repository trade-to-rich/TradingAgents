// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 给人看的预览：在时间线里那一行下面显示几行单元格。
 *
 * ── 只有两层，没有第三层 ──
 * 1. 工具声明的 hint（哪个列表、哪些字段、哪两列做日期与数值），
 *    并且是用类型校验过的——字段改名会编译失败，不会静默显示空白。
 * 2. 没有 hint 时，退回「模型读到文本的前几行」。
 *
 * ── 三个约束 ──
 * 只读工具自己那套强类型 payload，不去猜字段名；不带宽度（终端负责对齐与裁切）；
 * 单元格有字符上限，超了按可见字符切开。
 *
 * 为什么值得单写一层而不复用 render：模型要完整（能引用每个数字），
 * 人要一眼看清（只放关键几列）。两者取舍相反。
 */
import type { z } from "zod";
import type { Preview } from "../contracts/index.js";
import { displayNumber, displayPercent, oneLine, shortened } from "./tool-text.js";

/** 预览最多显示几行；多出来的会注明还有多少。 */
export const PREVIEW_ROWS = 3;

/** 每个单元格最多保留多少字符。刻意留得比终端能显示的宽，让终端自己做裁切——
 * 这里如果先裁，终端再裁一次就会丢掉信息。 */
export const PREVIEW_CELL_CHARS = 160;

/**
 * 一个值怎么写成文字。不指定时按类型自动决定（数字用 displayNumber，ISO 日期写成 "Nov 21"）。
 *
 * 各选项的含义：
 * - percent / signed：百分比，涨跌带 "+"。
 * - level：利率或收益率，两位小数，写成 "4.34%"。
 * - unit：按这条记录自己声明的单位写（如果单位是百分比就当 level 处理，否则按数字）。
 * - delta：变化量，用值自己的单位，写成 "+0.13"。
 * - instrument：标的名称，去掉后面的 key（"S&P 500 (series:...)" → "S&P 500"）。
 *
 * 为什么要这么细：同样是 4.34，写成 "4.34"、"4.34%"、"+4.34" 含义完全不同。
 * 收益率写成没有百分号的数字，读者会当成 4.34 元。
 */
type Format = "number" | "percent" | "signed" | "level" | "unit" | "delta" | "date" | "text" | "instrument";

// 指向 payload 内部的路径，由编译器检查：一个字段，或嵌套记录的字段（"max_drawdown.depth_pct"）。
// 用类型而不是字符串常量，是为了字段改名时编译就报错，而不是运行时显示空。
type Fields<T> = T extends unknown ? keyof T & string : never;
type Depth = [never, 0, 1];
type Nested<T, D extends number = 2> = [D] extends [never]
  ? never
  : T extends unknown
    ? {
        [K in keyof T & string]: NonNullable<T[K]> extends readonly unknown[]
          ? never
          : NonNullable<T[K]> extends Record<string, unknown>
            ? `${K}.${keyof NonNullable<T[K]> & string}` | `${K}.${Nested<NonNullable<T[K]>, Depth[D]>}`
            : never;
      }[keyof T & string]
    : never;
/** 一个字段，或最多两层嵌套的字段（"summary.spot.price"）。 */
type Path<T> = Fields<T> | Nested<T>;

/**
 * 一个单元格：单个字段、带标签的字段（"vol 48.2%"），或两个字段合成一个区间
 * （"day 137.90 to 143.05"）。
 */
type Cell<T> =
  | Path<T>
  | { field: Path<T>; label?: string; as?: Format }
  | { range: readonly [Path<T>, Path<T>]; label?: string; as?: Format };

type Lists<T> = {
  [K in keyof T & string]: NonNullable<T[K]> extends readonly (infer Item)[]
    ? Item extends object
      ? K
      : never
    : never;
}[keyof T & string];
type Columns<T> = {
  [K in keyof T & string]: NonNullable<T[K]> extends readonly unknown[] ? K : never;
}[keyof T & string];
type ItemOf<V> = NonNullable<V> extends readonly (infer Item)[] ? Item : never;
/** 往里一层的记录列表（"content.bullets"）。 */
type NestedLists<T> = {
  [K in keyof T & string]: NonNullable<T[K]> extends readonly unknown[]
    ? never
    : NonNullable<T[K]> extends Record<string, unknown>
      ? `${K}.${Lists<NonNullable<T[K]>>}`
      : never;
}[keyof T & string];
type ListPaths<T> = Lists<T> | NestedLists<T>;
/** 路径 P 所指列表里元素的记录类型。 */
type ItemAt<T, P extends string> = P extends `${infer K}.${infer Rest}`
  ? K extends keyof T
    ? ItemAt<NonNullable<T[K]>, Rest>
    : never
  : P extends keyof T
    ? ItemOf<T[P]>
    : never;

/**
 * 工具的预览要显示什么。三种形态：
 *
 * 1. list：单子里每条记录一行，`fields` 决定各列；带 `except` 的记录（比如失败项）不显示。
 * 2. record：整个 payload 只有一条，显示它的 `fields`。
 * 3. series：一行装下整条序列——起止日期、起止值、变化（百分比，利率则用差值）、最低与最高。
 *
 * replacesSummary：这张表已经说清了摘要要说的事，那一行就不用再单独显示摘要了。
 * 为什么需要：表格和摘要在时间线上是同一个位置，重复显示等于浪费一行。
 */
type PreviewHint<T> = { replacesSummary?: true } & (
  | {
      [K in ListPaths<T>]: {
        list: K;
        fields: readonly Cell<ItemAt<T, K>>[];
        except?: Fields<ItemAt<T, K>>;
        /** 每条记录在哪个字段里声明自己的单位（单位种类如 "percent"、"index_points"）。 */
        unit?: Path<ItemAt<T, K>>;
      };
    }[ListPaths<T>]
  | { record: readonly Cell<T>[] }
  | {
      series: {
        dates: Columns<T>;
        values: Columns<T>;
        change?: "percent" | "difference";
        /** 这些值是百分比形式的水平值（收益率）：写成 "4.34%"。 */
        levels?: true;
      };
    }
);

/** 校验通过后的单元格（路径已降为普通字符串）。 */
type AnyCell =
  | string
  | { field: string; label?: string; as?: Format }
  | { range: readonly [string, string]; label?: string; as?: Format };

/** 校验通过后的 hint。 */
type AnyHint = { replacesSummary?: true } & (
  | { list: string; fields: readonly AnyCell[]; except?: string; unit?: string }
  | { record: readonly AnyCell[] }
  | { series: { dates: string; values: string; change?: "percent" | "difference"; levels?: true } }
);

/** 工具持有的 hint 原始形式：只对能通过 schema 的 payload 生效，且已按那个类型校验过。 */
export type PreviewSpec = { readonly schema: z.ZodType; readonly hint: AnyHint };

/** 为 `schema` 这类 payload 声明的预览 hint（可以是工具的输出，也可以是它的某一种形态）。 */
export function hint<S extends z.ZodType>(schema: S, spec: PreviewHint<z.output<S>>): PreviewSpec {
  return { schema, hint: spec as unknown as AnyHint };
}

/**
 * 算出一条结果的预览。
 *
 * 取值顺序：第一个「schema 能匹配 payload」的 hint；没有 hint 时，从模型读到的正文里
 * 挑出「顶格开头、且比摘要多说了一些」的行。
 * 两者都拿不到就返回 undefined——那说明光看摘要就够了，不必再显示表格。
 *
 * year 用来省略同年日期的年份（今年的日期不写年）。
 */
export function previewOf(
  payload: unknown,
  {
    specs = [],
    text = "",
    summary = "",
    year,
  }: { specs?: readonly PreviewSpec[]; text?: string; summary?: string; year: number },
): Preview | undefined {
  for (const spec of specs) {
    if (!spec.schema.safeParse(payload).success) continue;
    const preview = fromHint(payload as Record<string, unknown>, spec.hint, year);
    if (preview) return capped(preview);
  }
  if (specs.length) return undefined;
  const fallback = fromText(text, summary);
  return fallback && capped(fallback);
}

/** 每个单元格压到上限之内，按人眼看到的字符切开（不切坏表情或组合字符）。 */
function capped(preview: Preview): Preview {
  return {
    ...preview,
    rows: preview.rows.map((row) => row.map((cell) => shortened(cell, PREVIEW_CELL_CHARS))),
  };
}

function fromHint(payload: Record<string, unknown>, spec: AnyHint, year: number): Preview | undefined {
  const replaces = spec.replacesSummary ? { replacesSummary: true as const } : {};
  if ("list" in spec) {
    const listed = at(payload, spec.list);
    const items = Array.isArray(listed) ? listed : [];
    const records = items.filter(
      (item): item is Record<string, unknown> =>
        !!item && typeof item === "object" && !(spec.except && spec.except in item),
    );
    if (!records.length) return undefined;
    const fields = spec.fields;
    const rows = records.slice(0, PREVIEW_ROWS).map((record) => {
      const unit = spec.unit === undefined ? undefined : at(record, spec.unit);
      return fields.map((cell) => cellText(record, cell, year, typeof unit === "string" ? unit : undefined));
    });
    return withMore({ rows, right: rightColumns(records, fields), ...replaces }, records.length);
  }
  if ("record" in spec) {
    const fields = spec.record;
    const row = fields.map((cell) => cellText(payload, cell, year)).filter(Boolean);
    return row.length ? { rows: [row], ...replaces } : undefined;
  }
  const shown = (value: number) =>
    spec.series.levels ? displayPercent(value, { level: true }) : displayNumber(value);
  const dates = payload[spec.series.dates] as unknown[];
  const values = payload[spec.series.values] as unknown[];
  const known = values.flatMap((value, index) =>
    typeof value === "number" && Number.isFinite(value) ? [{ value, date: dates[index] }] : [],
  );
  const first = known[0];
  const last = known.at(-1);
  if (!first || !last) return undefined;
  const numbers = known.map((one) => one.value);
  const change =
    spec.series.change === "difference"
      ? signed(last.value - first.value)
      : first.value !== 0
        ? displayPercent(((last.value - first.value) / Math.abs(first.value)) * 100, { signed: true })
        : "";
  const row = [
    `${dateText(first.date, year)} to ${dateText(last.date, year)}`,
    `${shown(first.value)} to ${shown(last.value)}`,
    change,
    `low ${shown(Math.min(...numbers))}`,
    `high ${shown(Math.max(...numbers))}`,
  ].filter(Boolean);
  return { rows: [row], ...replaces };
}

/** 从正文里取顶格开头的几行（跳过摘要那一行），并附上后面还有多少行。 */
function fromText(text: string, summary: string): Preview | undefined {
  const said = oneLine(summary);
  const lines = text
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^\s/.test(line) && !JSONISH.test(line))
    .map((line) => oneLine(line))
    .filter((line) => line !== said);
  if (!lines.length) return undefined;
  return withMore({ rows: lines.slice(0, PREVIEW_ROWS).map((line) => [line]) }, lines.length);
}

/**
 * 判断某一行是不是「纯 JSON 数据行」（如 {"maturity":"1M",...}）。
 *
 * 为什么要判断：这类行给模型读没问题，但给人看不合适。全篇都是这种行的结果，
 * 就只显示摘要，不显示表格——否则时间线上会出现一坨原始 JSON，完全没法读。
 */
const JSONISH = /^(?:-\s*)?(?:\([\w ]+\)\s*)?(?:[A-Za-z_][\w .-]*:\s*)?(?:\{"|\{\}|\[\{|\["|\[\]|\[-?\d)/;

function withMore(preview: Preview, total: number): Preview {
  return total > preview.rows.length ? { ...preview, more: total - preview.rows.length } : preview;
}

/** 在每条记录里都是数字的那些列：右对齐（数字右对齐才方便比较大小）。 */
function rightColumns(records: readonly Record<string, unknown>[], cells: readonly AnyCell[]) {
  const right = cells.flatMap((cell, index) => {
    // 区间（"day 137.90 to 143.05"）从左边读起；日期和文本同样左对齐。
    if (typeof cell !== "string" && ("range" in cell || cell.as === "date" || cell.as === "text")) return [];
    const path = typeof cell === "string" ? cell : cell.field;
    const values = records
      .map((record) => at(record, path))
      .filter((value) => value !== null && value !== undefined);
    return values.length && values.every((value) => typeof value === "number") ? [index] : [];
  });
  return right.length ? right : undefined;
}

/** unit：这条记录声明的数值单位种类（有的话）。 */
function cellText(record: Record<string, unknown>, cell: AnyCell, year: number, unit?: string): string {
  if (typeof cell === "string") return valueText(at(record, cell), undefined, year);
  const label = cell.label ? `${cell.label} ` : "";
  if ("range" in cell) {
    const [from, to] = cell.range.map((path) => valueText(at(record, path), cell.as, year, unit));
    return from && to ? `${label}${from} to ${to}` : "";
  }
  const value = valueText(at(record, cell.field), cell.as, year, unit);
  return value ? `${label}${value}` : "";
}

/** 路径处的值：一个字段，或嵌套记录里的字段。 */
function at(record: Record<string, unknown>, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (value, key) =>
        value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined,
      record,
    );
}

/** payload 给出的日期形态：ISO 格式，可能带时间，也可能前面带星期（"Friday 2026-11-06"）。 */
const ISO_DATE = /^(?:[A-Z][a-z]+ )?(\d{4})-(\d{2})-(\d{2})/;

/**
 * 判断一个值是否以百分比表示：看它自己的单位，或者看它的变化量用什么单位
 * （百分点就是百分比值的变化量）。
 * 这决定了它变化时该写 "+0.13" 还是 "+0.13%"——这两种写法含义差 100 倍。
 */
const PERCENT_UNITS = new Set(["percent", "percentage_points"]);

function valueText(value: unknown, as: Format | undefined, year: number, unit?: string): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    if (as === "percent") return displayPercent(value);
    if (as === "signed") return displayPercent(value, { signed: true });
    if (as === "level" || (as === "unit" && unit !== undefined && PERCENT_UNITS.has(unit)))
      return displayPercent(value, { level: true });
    if (as === "delta") return `${value > 0 ? "+" : ""}${displayNumber(value)}`;
    return displayNumber(value);
  }
  if (typeof value === "string") {
    // 我们的标的描述是「名称 + 括号里的 key 与交易所」；在这里只要名称就够了。
    if (as === "instrument") return oneLine(value.replace(/\s*\([^()]*\)\s*$/, ""));
    if (as === "date" || (as === undefined && ISO_DATE.test(value))) return dateText(value, year);
    return oneLine(value);
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  return "";
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** ISO 日期写成 "Nov 21" 这种形式；不是当年的话，再补上年份。 */
export function dateText(value: unknown, year: number): string {
  const match = typeof value === "string" ? ISO_DATE.exec(value) : null;
  if (!match) return typeof value === "string" ? oneLine(value) : "";
  const [, y, m, d] = match;
  const day = `${MONTHS[Number(m) - 1]} ${Number(d)}`;
  return Number(y) === year ? day : `${day} ${y}`;
}

/** 带符号的差值："+0.13"、"-0.13"（利率的变化量用它自己的单位，不加百分号）。 */
function signed(value: number): string {
  const shown = displayNumber(value);
  return value > 0 ? `+${shown}` : shown;
}
