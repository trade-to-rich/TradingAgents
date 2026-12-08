// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Tauric AI 自家的研究内容：新闻摘要、个股论点、本周主题、每日研报。
 *
 * ── 这是模型写的观点，不是数据 ──
 * 所以它在任何地方显示都要标明出处，不能和工具查出来的数据混在一起。
 * 混在一起最危险：读者会以为「某只票值得买」是查证过的事实。
 */
import { z } from "zod";
import { message } from "../contracts/index.js";
import type { Syntheses, Synthesis } from "../data/capabilities.js";
import { hint } from "./preview.js";
import { referenceTo } from "./references.js";
import { defineTool, ToolRefusalError } from "./tool.js";
import { indented, instrumentLine, oneLine, provenanceOf, roomIn, shownOf, symbol } from "./tool-text.js";

const VIEWS = ["stock_digest", "market_digest", "thesis", "themes", "research"] as const;
const NEEDS_SYMBOL = new Set(["stock_digest", "thesis", "research"]);
/** Said with every result: whose writing it is, and how to weigh it. */
const LABEL =
  "Tauric AI's synthesis, written by a model from the news and data: weigh it as an informed opinion and check its figures against the data tools, not as data.";

const OUT = z.object({
  view: z.enum(VIEWS),
  subject: z.string(),
  for_date: z.string().nullable(),
  generated_at: z.string().nullable(),
  superseded: z.boolean().nullable(),
  stance: z.string().nullable(),
  content: z.unknown(),
});

export function tauricViewTool(syntheses: Syntheses) {
  return defineTool({
    name: "tauric_view",
    description:
      "Tauric AI's own research, written by a model (an opinion to weigh, not data): stock_digest (a security's " +
      "news digest, each point citing its articles), market_digest (the market's), thesis (a security's thesis with " +
      "its drivers and risks), themes (the week's themes across the news), research (the daily research report on a " +
      "covered security, with its stance). Use it as a second opinion beside the data tools.",
    kind: "data",
    parallelSafe: true,
    input: z.object({
      view: z.enum(VIEWS),
      symbol: symbol.optional().describe("For stock_digest, thesis and research"),
    }),
    output: OUT,
    // 摘要里的每个要点一行，带正负倾向；摘要那行写清这是谁的写作。
    preview: [
      hint(
        OUT.extend({
          content: z.object({
            bullets: z.array(z.object({ polarity: z.string().nullable(), text: z.string() })),
          }),
        }),
        { list: "content.bullets", fields: ["polarity", "text"] },
      ),
    ],
    label: ({ view, symbol }) => `${view.replaceAll("_", " ")}${symbol ? ` ${symbol}` : ""}`,
    async run({ view, symbol }, { signal }) {
      if (NEEDS_SYMBOL.has(view) && !symbol) throw new ToolRefusalError(`${view} needs a symbol`);
      const call = { signal };
      const sourced =
        view === "stock_digest"
          ? await syntheses.digest(symbol, call)
          : view === "market_digest"
            ? await syntheses.digest(undefined, call)
            : view === "thesis"
              ? await syntheses.thesis(symbol as string, call)
              : view === "themes"
                ? await syntheses.themes(call)
                : await syntheses.research(symbol as string, call);
      const data: Synthesis = sourced.data;
      // 全市场视角的视图描述的是市场本身，即使调用时顺手带了个标的也不算数——
      // 否则会显示成「关于 QQQ 的市场观点」，把它缩小成了单只票的判断。
      const forSymbol = NEEDS_SYMBOL.has(view) ? symbol : undefined;
      const subject = data.instrument ? instrumentLine(data.instrument) : (forSymbol ?? "the market");
      return {
        payload: {
          view,
          subject,
          for_date: data.for_date,
          generated_at: data.generated_at,
          superseded: data.superseded,
          stance: data.stance,
          content: data.content,
        },
        provenance: {
          ...provenanceOf(sourced, {
            subject: forSymbol ?? "market",
            as_of: data.for_date ?? data.generated_at?.slice(0, 10),
          }),
          notes: [...(sourced.notes ?? []), LABEL],
        },
        summary: message(
          "tool.tauricView",
          data.generated_at ? { written: data.generated_at.slice(0, 10) } : {},
        ),
      };
    },
    render(answer, { id, room }) {
      const head = [
        `${answer.view.replaceAll("_", " ")} of ${answer.subject}${answer.for_date ? ` for ${answer.for_date}` : ""}${answer.generated_at ? `, written ${answer.generated_at}` : ""}${answer.superseded ? " (a later version exists)" : ""}${answer.stance ? `; stance on the 12-month return: ${answer.stance}` : ""}`,
      ];
      return [
        ...head,
        ...shownOf(linesOf(answer.content), roomIn(room, head), id ? referenceTo(id, "content") : undefined),
      ];
    },
  });
}

/** Writing as lines: a report's own lines; points with their articles; themes with their members. */
function linesOf(content: unknown): string[] {
  if (typeof content === "string") return content.split(/\r?\n/).filter((line) => line.trim());
  if (content === null || typeof content !== "object") return [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(content)) {
    if (Array.isArray(value)) {
      lines.push(`${key.replaceAll("_", " ")}:`);
      for (const item of value) lines.push(itemLine(item));
    } else if (value !== null && typeof value === "object") {
      lines.push(`${key.replaceAll("_", " ")}: ${oneLine(JSON.stringify(value))}`);
    } else if (value !== null && value !== undefined) {
      lines.push(
        `${key.replaceAll("_", " ")}: ${typeof value === "string" ? indented(value, "").trim() : value}`,
      );
    }
  }
  return lines;
}

function itemLine(item: unknown): string {
  if (item === null || typeof item !== "object") return `- ${oneLine(String(item))}`;
  const one = item as {
    text?: string;
    name?: string;
    summary?: string;
    size?: number;
    members?: { name: string; mentions: number }[];
    article_ids?: string[];
    polarity?: string;
  };
  if (one.members) {
    const members = one.members
      .slice(0, 8)
      .map((member) => `${member.name} (${member.mentions})`)
      .join(", ");
    return `- ${one.size ?? one.members.length} entities, most mentioned: ${oneLine(members)}`;
  }
  const words = [one.name, one.text ?? one.summary].filter(Boolean).join(": ");
  const articles = one.article_ids?.length ? ` [articles ${one.article_ids.slice(0, 5).join(", ")}]` : "";
  return `- ${one.polarity ? `(${one.polarity}) ` : ""}${oneLine(words || JSON.stringify(item))}${articles}`;
}
