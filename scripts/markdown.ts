// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 把模型写的 Markdown 渲染成终端能读的样子。
 *
 * 交互界面走 ink，由组件负责排版；但 `./start.sh -p "问题"` 这条路径是把答案
 * `console.log` 出来的，Markdown 符号原样落屏 —— `**结论**` 带着星号、`## 一、`
 * 和正文一个字号、表格的竖线堆成一片。这里补上这一层。
 *
 * 只处理模型实际会写的几种元素，不做通用 Markdown：
 *   标题（## / ###）  加粗  行内代码  列表  表格  引用编号 [e7]
 *
 * 颜色只在终端支持时输出（stdout 不是 tty 时会自动关掉），这样重定向到文件、
 * 管道给 less、或者飞书那边拿到的仍然是干净的文本。
 */

/** 终端能力的开关：非 tty 或 NO_COLOR 时全部降级为纯文本。 */
const tty = process.stdout.isTTY === true && !process.env.NO_COLOR;

const STYLE = {
  reset: "\u001b[0m",
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  italic: "\u001b[3m",
  /** 章节标题：青色，和大段正文区分开 */
  heading: "\u001b[36m",
  /** 小标题：黄色 */
  subheading: "\u001b[33m",
  /** 引用编号：暗色，它是溯源用的，不该抢正文的视线 */
  cite: "\u001b[2;36m",
  /** 表格分隔线与表头 */
  rule: "\u001b[2m",
} as const;

type Style = keyof typeof STYLE;

/** 按开关包上颜色；关掉时原样返回。 */
function paint(text: string, ...styles: Style[]): string {
  if (!tty || styles.length === 0) return text;
  return `${styles.map((style) => STYLE[style]).join("")}${text}${STYLE.reset}`;
}

/**
 * 显示宽度：CJK 与全角标点各占两列。
 *
 * 表格要对齐就得自己数宽度 —— `"一、价格位置".length` 是 7，但屏幕上是 14 列。
 */
function width(text: string): number {
  // 去掉 ANSI 转义，它们不占列
  const plain = text.replace(/\u001b\[[0-9;]*m/g, "");
  let columns = 0;
  for (const char of plain) {
    const code = char.codePointAt(0) ?? 0;
    const wide =
      (code >= 0x1100 && code <= 0x115f) || // 谚文字母
      (code >= 0x2e80 && code <= 0xa4cf) || // CJK 部首、假名、汉字
      (code >= 0xac00 && code <= 0xd7a3) || // 谚文音节
      (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容汉字
      (code >= 0xfe30 && code <= 0xfe6f) || // CJK 兼容形式
      (code >= 0xff00 && code <= 0xff60) || // 全角形式
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f9ff); // 表情
    columns += wide ? 2 : 1;
  }
  return columns;
}

/** 按显示宽度右补空格。 */
function pad(text: string, to: number): string {
  return text + " ".repeat(Math.max(0, to - width(text)));
}

/**
 * 行内样式：`**粗**`、`` `代码` ``、`[e7]` 引用。
 *
 * 引用编号压暗是因为它们在大段文字里出现得很密，全部高亮反而看不清重点。
 */
function inline(text: string): string {
  return text
    .replace(/`([^`]+)`/g, (_all, code: string) => paint(code, "dim"))
    .replace(/\*\*([^*]+)\*\*/g, (_all, body: string) => paint(body, "bold"))
    .replace(/\[(e\d+(?:\s*,\s*e\d+)*)\]/g, (_all, ids: string) => paint(`[${ids}]`, "cite"));
}

/** 表格的一行：拆出单元格。 */
function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/**
 * 渲染一张表：每条表头与内容的列宽各自对齐，用一条细线隔开。
 *
 * 终端的表格没有边框更耐看 —— 竖线一多，数字挤在一起反而难扫。
 */
function table(rows: string[]): string[] {
  // 第二行是 `|---|---|` 这种分隔行，它只告诉我们哪些列是数值对齐，不输出
  const separator = rows.findIndex((row) => /^\|[\s:|-]+\|$/.test(row.trim()));
  const header = rows[0] ? cellsOf(rows[0]) : [];
  const body = rows.filter((_row, at) => at !== 0 && at !== separator).map(cellsOf);

  const columns = Math.max(header.length, ...body.map((row) => row.length));
  // 每列按内容取最大宽度，但设上限：模型偶尔在单元格里写一整句话，
  // 不封顶的话整张表会被撑到折行，反而更难读。超过上限的内容原样保留、不截断，
  // 只是那一行会略长 —— 比把表格压烂好。
  const MAX = 30;
  const widths = Array.from({ length: columns }, (_, at) =>
    Math.min(MAX, Math.max(width(header[at] ?? ""), ...body.map((row) => width(row[at] ?? "")))),
  );

  const out: string[] = [];
  if (header.length) {
    out.push(header.map((cell, at) => paint(pad(inline(cell), widths[at] as number), "bold")).join("  "));
    out.push(paint(widths.map((size) => "─".repeat(size)).join("  "), "rule"));
  }
  for (const row of body) {
    // 纯数字或带正负号的数值右对齐，读一列数字时尾位对得整齐
    out.push(
      row
        .map((cell, at) => {
          const size = widths[at] as number;
          const numeric = /^[-+]?[\d.,]+%?$/.test(cell);
          return numeric
            ? " ".repeat(Math.max(0, size - width(cell))) + inline(cell)
            : pad(inline(cell), size);
        })
        .join("  ")
        .trimEnd(),
    );
  }
  return out;
}

/**
 * 渲染整篇答案。
 *
 * 输入是模型写的 Markdown 原文，输出是逐行的终端文本。
 */
export function renderMarkdown(markdown: string): string[] {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let at = 0;

  while (at < lines.length) {
    const line = lines[at] as string;

    // 表格：连续的 | 开头行
    if (line.trim().startsWith("|")) {
      const rows: string[] = [];
      while (at < lines.length && (lines[at] as string).trim().startsWith("|")) {
        rows.push(lines[at] as string);
        at += 1;
      }
      out.push(...table(rows), "");
      continue;
    }

    // 标题
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const depth = (heading[1] as string).length;
      const text = (heading[2] as string).trim();
      out.push("");
      if (depth <= 2) {
        // 一级章节：加粗 + 青色，上下各留一行空白，扫读时一眼能定位
        out.push(paint(text, "bold", "heading"));
        out.push(paint("─".repeat(Math.min(60, Math.max(8, width(text)))), "rule"));
      } else {
        out.push(paint(text, "subheading"));
      }
      at += 1;
      continue;
    }

    // 分隔线
    if (/^---+$/.test(line.trim())) {
      out.push(paint("─".repeat(60), "rule"));
      at += 1;
      continue;
    }

    // 无序列表：保留缩进层级，项目符号换成小圆点
    const item = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (item) {
      const depth = Math.floor((item[1] as string).length / 2);
      out.push(`${"  ".repeat(depth)}  · ${inline(item[2] as string)}`);
      at += 1;
      continue;
    }

    // 有序列表
    const ordered = /^(\s*)(\d+)\.\s+(.*)$/.exec(line);
    if (ordered) {
      const depth = Math.floor((ordered[1] as string).length / 2);
      out.push(`${"  ".repeat(depth)}  ${paint(`${ordered[2]}.`, "dim")} ${inline(ordered[3] as string)}`);
      at += 1;
      continue;
    }

    // 引用
    if (line.startsWith("> ")) {
      out.push(paint(`│ ${inline(line.slice(2))}`, "dim"));
      at += 1;
      continue;
    }

    out.push(inline(line));
    at += 1;
  }

  // 连续空行压成一个
  return out.filter((line, index) => line.trim() !== "" || (out[index - 1] ?? "").trim() !== "");
}

/** 把一行压暗输出，用于"完成：…"这类附注。 */
export function paintDim(text: string): string {
  return paint(text, "dim");
}
