// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把工具的结果写成模型读的文本：先是结果编号和数据来源，然后是 payload 的各字段、
 * 各列表，以及工具声明为表格的那些列表（每列一条）。
 *
 * ── 三种写入方式，由工具决定 ──
 * 1. 工具自己写了 render：由它全权措辞（适合结构不规则的内容）。
 * 2. 工具声明了 table：几个等长数组横过来排成表（适合行情、财报这种多列数据）。
 * 3. 都没写：默认逐字段平铺（只适合字段少且自解释的结果）。
 *
 * ── 表格太长怎么办 ──
 * 保留最新的那些行（金融数据看最近的最有用），但每一行都还能按编号取回，
 * 所以「没显示」不等于「没有」。
 */
import { message, withWeekday } from "../contracts/index.js";
import { CALLS } from "../contracts/limits.js";
import { referenceTo } from "./references.js";
import type { Provenance } from "./tool.js";
import { fitting, sourceOf } from "./tool-text.js";

export function renderResult(result: {
  id?: string;
  tool: string;
  label: string;
  provenance: Provenance;
  payload: unknown;
  table?: readonly string[];
  /** 工具自己对 payload 的措辞，写在标题下面。 */
  render?: (payload: never, at: { id?: string; room: number }) => string[];
  /** 这段文本允许占多少字符；不指定则用模型自己的预算。 */
  room?: number;
  /** 这条是在重新展示某个已记录的结果（evidence 工具）；被截掉的剩余部分到哪里去读。 */
  of?: string;
}): string {
  const room = result.room ?? CALLS.textChars;
  const { id, provenance, payload } = result;
  const about = [
    ...(provenance.as_of ? [`as of ${withWeekday(provenance.as_of)}`] : []),
    ...(id ? [`reference its data as ${referenceTo(id, "<field>")}`] : []),
  ];
  const head = [
    `${id ? `[${id}] ` : ""}${result.tool}${result.label ? ` ${result.label}` : ""}${about.length ? ` (${about.join("; ")})` : ""}`,
    message("data.source", { source: sourceOf(provenance) }),
    ...(provenance.notes ?? []),
  ];
  if (result.render) {
    const used = head.join("\n").length + 1;
    return [...head, ...result.render(payload as never, { ...(id ? { id } : {}), room: room - used })].join(
      "\n",
    );
  }
  const record = payload !== null && typeof payload === "object" && !Array.isArray(payload);
  if (!record) return [...head, `value: ${JSON.stringify(payload)}`].join("\n");
  const fields = payload as Record<string, unknown>;
  const columns = (result.table ?? []).filter((name) => Array.isArray(fields[name]));
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || columns.includes(key)) continue;
    const left = room - head.join("\n").length - 1;
    const at = id ?? result.of;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      if (value.length) head.push(`${key}:`, ...value.map((item) => `- ${item}`));
    } else if (typeof value === "string" && at && key.length + 2 + value.length > left) {
      // 文本超出空间时就在溢出处截断，并注明「剩下的用什么调用接着读」。
      // 只说「截断了」是不够的——模型得知道下一步怎么做才能拿全。
      const note = (cut: number, path: string) =>
        `[cut: ${cut} of ${value.length} characters not shown; the rest: evidence with id ${at}, path ${path}]`;
      // 先按「注释最长的情况」预留空间（两个数字都取最大位数），避免注释本身超出去。
      const longest = note(value.length, restOf(key, value.length)).length;
      const shown = Math.max(0, left - key.length - 2 - longest - 1);
      head.push(`${key}: ${value.slice(0, shown)}`, note(value.length - shown, restOf(key, shown)));
    } else head.push(`${key}: ${scalar(value)}`);
  }
  if (!columns.length) return head.join("\n");
  const lists = columns.map((name) => fields[name] as unknown[]);
  const count = Math.max(...lists.map((list) => list.length));
  const newestFirst = Array.from({ length: count }, (_, i) =>
    lists.map((list) => cell(list[count - 1 - i])).join(","),
  );
  const header = columns.join(",");
  const note = (shown: number) =>
    `rows ${shown} of ${count} shown, the newest${id ? `; every row is in ${referenceTo(id, columns[0])}` : ""}`;
  let kept = fitting(newestFirst, room - [...head, header].join("\n").length - 1);
  if (kept < count) kept = fitting(newestFirst, room - [...head, header, note(count)].join("\n").length - 2);
  const rows = newestFirst.slice(0, kept).reverse();
  return [...head, header, ...rows, ...(kept < count ? [note(kept)] : [])].join("\n");
}

/**
 * 按人写数字的方式输出：去掉二进制舍入噪声（4.0000000000000036 → 4）。
 * 注意「只影响文本」——内部的数值仍是完整的，后续计算用的是精确值，不是显示出来的这个。
 */
function number(value: number): string {
  return Number.isFinite(value) && !Number.isInteger(value)
    ? String(Number(value.toPrecision(15)))
    : String(value);
}

/**
 * 给出「已显示前 shown 个字符之后，剩余部分在哪个路径上」。
 * 如果原路径是个区间（如 closes[0:50]），剩余的路径要从它的起点往后挪。
 * 这是分页读取能接上的基础。
 */
function restOf(path: string, shown: number): string {
  const from = /\[(\d+):\]$/.exec(path);
  return from ? `${path.slice(0, from.index)}[${Number(from[1]) + shown}:]` : `${path}[${shown}:]`;
}

function scalar(value: unknown): string {
  if (value === null) return "none";
  if (typeof value === "number") return number(value);
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
    return String(value);
  return JSON.stringify(value);
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return number(value);
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : JSON.stringify(value);
}
