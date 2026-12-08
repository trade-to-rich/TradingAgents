// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** Income statement, balance sheet or cash flow of one company, from its SEC filings. */
import { z } from "zod";
import { message } from "../contracts/index.js";
import type { Statements } from "../data/capabilities.js";
import { type FiscalYear, fiscalLabel } from "./fiscal.js";
import { referenceTo } from "./references.js";
import { defineTool } from "./tool.js";
import {
  amount,
  fieldNotes,
  fitting,
  instrumentLine,
  oneLine,
  provenanceOf,
  roomIn,
  shownOf,
  successionNotes,
  symbol,
} from "./tool-text.js";

const LINE = z.object({
  line: z.string(),
  value: z.number().nullable(),
  unit: z.string().nullable(),
  /** The predecessor that filed this value, in a period drawn from both filers. */
  predecessor_cik: z.string().optional(),
  /** What the value does not carry, and why. */
  notes: z.string().optional(),
});
const PERIOD = z.object({
  start: z.string().nullable(),
  end: z.string(),
  /** Its fiscal name ("fiscal Q3 2026"), when known. */
  label: z.string(),
  /** The filings its values come from. */
  filings: z.array(z.string()),
  /** A quarter whose values all come from an annual report: a fourth quarter is not filed on its own. */
  from_annual_report: z.boolean().default(false),
  lines: z.array(LINE),
});
export const STATEMENT = z.object({
  symbol: z.string(),
  instrument: z.string(),
  statement: z.string(),
  period_type: z.string(),
  succession: z.array(z.string()),
  periods: z.array(PERIOD),
  next_cursor: z.string().nullable(),
  /** How many periods were asked for, for the next page's call. */
  per_page: z.number(),
});

export function statementsTool(statements: Statements) {
  return defineTool({
    name: "statements",
    description:
      "One financial statement of a US-listed company from its SEC filings, newest period first, each value with the " +
      "filing it comes from. Up to 3 periods per call; page with `after`. Every line can be referenced, such as " +
      `${referenceTo("e4", "periods[0].lines")}. For trailing twelve months, add the last four quarters with calc.`,
    kind: "data",
    parallelSafe: true,
    input: z.object({
      symbol,
      statement: z.enum(["income_statement", "balance_sheet", "cash_flow"]),
      period_type: z.enum(["quarterly", "annual"]).default("quarterly"),
      periods: z.number().int().min(1).max(3).default(3).describe("How many periods, newest first"),
      after: z
        .string()
        .min(1)
        .optional()
        .describe("The cursor a previous call returned, for the next periods"),
    }),
    output: STATEMENT,
    label: ({ symbol, statement, period_type, after }) =>
      `${symbol} ${statement.replaceAll("_", " ")}, ${period_type}${after ? ", more" : ""}`,
    async run({ symbol, statement, period_type, periods, after }, { signal }) {
      const sourced = await statements.statement(
        symbol,
        { statement, periodType: period_type, limit: periods, ...(after ? { after } : {}) },
        { signal },
      );
      const answer = sourced.data;
      // 季度要标成「财年Q几」，这个信息得从年报里推：因为不同公司的财年起点不同，
      // 光看日期「2026-03-31」分不清那是第一季度还是第四季度。
      //
      // 为此多读一次年报，但读失败就算了（不因此让整个调用失败）——
      // 少了标签只是显示差一点，不必为它放弃已有的数据。
      // 只有最近三个财年能给季度打标签，更早的季度只保留日期。
      let years: FiscalYear[] = [];
      if (period_type === "quarterly" && answer.periods.length) {
        const annual = await statements
          .statement(symbol, { statement, periodType: "annual", limit: 3 }, { signal })
          .catch(() => undefined);
        years = (annual?.data.periods ?? []).flatMap((period) => {
          const start = period.lines.find((line) => line.period_start)?.period_start;
          return start ? [{ start, end: period.period_end }] : [];
        });
      }
      const labelOf = (periodEnd: string) =>
        period_type === "annual" ? `fiscal year ending ${periodEnd}` : fiscalLabel(periodEnd, years);
      const shown = answer.periods.map((period) => {
        const filings = new Map<string, string>();
        // 有些期间的数据一半来自前身主体、一半来自当前主体。这种情况下要逐行标注
        // 「这个数是前身报的」，否则读者会以为整张表都是当前主体自己报的。
        const sources = period.lines.flatMap((line) => line.sources ?? []);
        const mixed =
          sources.some((source) => source.predecessor) && sources.some((source) => !source.predecessor);
        const lines = period.lines.map((line) => {
          for (const source of line.sources ?? []) {
            filings.set(
              source.accession,
              `${source.form} ${source.accession} accepted ${source.accepted_at}${source.predecessor ? ` (predecessor CIK ${source.cik})` : ""}`,
            );
          }
          const notes = fieldNotes(line.field_states);
          const predecessor = mixed ? (line.sources ?? []).find((source) => source.predecessor) : undefined;
          return {
            line: oneLine(line.line),
            value: line.value ?? null,
            unit: line.unit ? oneLine(line.unit) : null,
            ...(predecessor ? { predecessor_cik: String(predecessor.cik) } : {}),
            ...(notes ? { notes } : {}),
          };
        });
        return {
          start: period.lines.find((line) => line.period_start)?.period_start ?? null,
          end: period.period_end,
          label: labelOf(period.period_end),
          filings: [...filings.values()],
          from_annual_report:
            period_type === "quarterly" &&
            sources.length > 0 &&
            sources.every((source) => /^10-K/.test(source.form ?? "")),
          lines,
        };
      });
      return {
        payload: {
          symbol,
          instrument: instrumentLine(answer.instrument),
          statement,
          period_type,
          succession: successionNotes(answer.succession),
          periods: shown,
          next_cursor: answer.next_cursor ?? null,
          per_page: periods,
        },
        provenance: provenanceOf(sourced, { subject: symbol, as_of: shown[0]?.end }),
        summary: message("tool.statement", { count: shown.length }),
      };
    },
    render(answer, { id, room }) {
      const head = [
        `${answer.instrument}: ${answer.statement.replaceAll("_", " ")}, ${answer.period_type}, ${answer.periods.length} periods`,
        ...answer.succession,
        ...(answer.periods.length ? [] : ["No periods in this range."]),
      ];
      const more = answer.next_cursor
        ? [`next periods: statements with after=${answer.next_cursor}, periods=${answer.per_page}`]
        : [];
      const blocks = answer.periods.map((period) => {
        const span = period.start ? `${period.start} to ${period.end}` : `at ${period.end}`;
        const title = `${span}${period.label ? `, ${period.label}` : ""} (from ${period.filings.join("; ") || "no filing named"})${period.from_annual_report ? "; this quarter's values come from the annual report (10-K), as a fourth quarter is not filed on its own: say so when you cite them" : ""}`;
        const lines = period.lines.map((line) => {
          const value =
            line.value === null ? "no value" : `${amount(line.value)} ${line.unit ?? ""}`.trimEnd();
          const filer = line.predecessor_cik ? ` [predecessor CIK ${line.predecessor_cik}]` : "";
          return `  ${line.line}: ${value}${filer}${line.notes ? ` (${line.notes})` : ""}`;
        });
        return { title, lines };
      });
      const whole = blocks.map((block) => [block.title, ...block.lines].join("\n"));
      const left = (kept: number) =>
        kept < blocks.length
          ? [
              `(${blocks.length - kept} later periods not shown${id ? `; each is in ${referenceTo(id, "periods")}` : ""})`,
            ]
          : [];
      const kept = fitting(whole, roomIn(room, head, more, left(0)));
      const body = whole.slice(0, kept);
      // 某个期间太长装不下：显示它的前几行，并指出全部行在哪（按编号引用）。
      const cut = blocks[kept];
      if (cut) {
        const rest = id ? referenceTo(id, `periods[${kept}].lines`) : undefined;
        const lines = shownOf(cut.lines, roomIn(room, head, body, [cut.title], left(kept + 1), more), rest);
        // 只有当这个期间至少能显示一行时才显示；一行都装不下就直接给说明，
        // 避免界面上出现一个只有标题、没有数据的空块。
        if (lines.length > 1) return [...head, ...body, cut.title, ...lines, ...left(kept + 1), ...more];
      }
      return [...head, ...body, ...left(kept), ...more];
    },
  });
}
