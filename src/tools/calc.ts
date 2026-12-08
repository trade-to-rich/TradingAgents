// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** Arithmetic over figures and series, given or referenced, so the model never computes in its head. */
import { z } from "zod";
import { evaluate, type Value } from "../compute/expression.js";
import { referenceTo } from "./references.js";
import { defineTool, refable, ToolRefusalError } from "./tool.js";
import { displayNumber } from "./tool-text.js";

const VALUE = refable(z.union([z.number(), z.array(z.number().nullable())]));

/**
 * 每次拒绝时都附上这段：正确的调用长什么样。
 *
 * 为什么必须附：模型最常见的两种错法是「把表达式写成对象」和「把引用塞进字符串里」。
 * 只说「你错了」它会再猜一次，多半还是错；直接给正确写法，下一轮就能改对。
 * 这就是「错误消息本身也是提示词」的具体做法。
 */
const HINT =
  '. Write it as {"expression": "(a - b) / b * 100", "values": {"a": 644.16, "b": 759.66}} — ' +
  "the expression is one bare string, and a reference goes in `values` as " +
  `${referenceTo("e7", "closes")}; for several results write a list like [(a - b) / b * 100, c / d * 100]`;

export function calcTool() {
  return defineTool({
    name: "calc",
    description:
      "Evaluate an arithmetic expression over named values: numbers, + - * / ^, parentheses, lists of figures " +
      "([a / b * 100, c / d * 100] gives each), indexing (closes[-1] is the last), slices (closes[-20:] is the last 20), and abs sqrt ln log exp round min max sum mean stdev count first last pct_change, and the sample statistics var, median, " +
      "percentile(xs, p) (linear between the sorted values, p from 0 to 100), skew and kurt (excess kurtosis), as spreadsheets define them. Give each " +
      `value as a number, a list, or a reference to an earlier result (${referenceTo("e7", "closes")}, ${referenceTo("e7", "closes[-1]")}). Use it ` +
      "for any figure you derive instead of working it out yourself.",
    kind: "compute",
    parallelSafe: true,
    input: z.object({
      expression: z
        .string()
        .min(1)
        .max(2_000)
        .describe(
          "Such as (b - a) / a * 100, mean(closes) or [(b - a) / a * 100, c / d * 100]. " +
            "A bare expression string, never JSON and never an object: name values here and give them in `values`. " +
            "For several results write a list [(a - b) / b * 100, c / d * 100], which answers in the same order; an object as the expression is refused.",
        ),
      values: z
        .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), VALUE)
        .default({})
        .describe(
          "The values the expression names, each a number, a list, or a reference to an earlier result " +
            `(${referenceTo("e7", "closes")}, ${referenceTo("e7", "closes[-1]")}). ` +
            'So {"expression": "(last / peak - 1) * 100", "values": {"last": 644.16, "peak": 759.66}}.',
        ),
    }),
    output: z.object({
      expression: z.string(),
      value: z.union([z.number(), z.array(z.number().nullable())]),
    }),
    label: ({ expression }) => expression,
    async run({ expression, values }) {
      const result = evaluate(expression, values as Record<string, Value>);
      if ("error" in result) throw new ToolRefusalError(`calc: ${result.error}${HINT}`);
      // 值本身保留完整精度，供后续继续计算；只有写成人读的文本时才去掉二进制舍入噪声。
      // 两者不能混：如果内部也用显示值，多次运算后误差会累积。
      const { value } = result;
      return {
        payload: { expression, value: typeof value === "number" ? value : [...value] },
        provenance: { source: "computed", syncs: true },
        // label 显示表达式（说明「算的是什么」）；summary 显示结果值（一眼看到答案）。
        summary:
          typeof value === "number"
            ? displayNumber(value)
            : value.map((item) => (item === null ? "n/a" : displayNumber(item))).join(", "),
      };
    },
  });
}
