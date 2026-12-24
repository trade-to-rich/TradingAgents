// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * calc 与求值器的可用性测试：模型按自然写法写公式时应当算得出来，写错了应当收到能改对的提示。
 *   · expression 可以是字符串，也可以是字符串列表（返回同序数组）
 *   · pct_change(series) 给逐期百分比变化，能被 stdev 等统计函数消费
 *   · argmax / argmin 给一条序列里极值所在的下标（找高点日、算距峰天数）
 *   · schema 校验失败的消息带上工具声明的修正示例（inputHint）
 */
import { describe, expect, test } from "bun:test";
import { evaluate } from "../../src/compute/expression.js";
import type { JsonValue } from "../../src/contracts/index.js";
import { calcTool } from "../../src/tools/calc.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { ToolRefusalError } from "../../src/tools/tool.js";

const tool = calcTool();

function calc(args: { expression: string | string[]; values?: Record<string, unknown> }) {
  return tool.run(tool.input.parse(args), { signal: new AbortController().signal });
}

function run(args: Record<string, JsonValue>, callId: string) {
  return new ToolRegistry([tool]).execute({ callId, name: "calc", args }, new Set(["calc"]), {
    signal: new AbortController().signal,
  });
}

describe("calc", () => {
  test("accepts a list of expression strings and answers in the same order", async () => {
    const answer = await calc({
      expression: ["(closes[-1] / max(closes) - 1) * 100", "mean(closes[-2:])"],
      values: { closes: [100, 120, 90] },
    });
    expect("payload" in answer && answer.payload.expression).toBe(
      "[(closes[-1] / max(closes) - 1) * 100, mean(closes[-2:])]",
    );
    expect("payload" in answer && answer.payload.value).toEqual([-25, 105]);
  });

  test("pct_change over a series, argmax/argmin, and steps since the peak", () => {
    const changes = evaluate("pct_change(xs)", { xs: [100, 110, 99] });
    expect("value" in changes && Array.isArray(changes.value)).toBe(true);
    if ("value" in changes && Array.isArray(changes.value)) {
      expect(changes.value[0]).toBeCloseTo(10, 6);
      expect(changes.value[1]).toBeCloseTo(-10, 6);
    }
    expect(evaluate("argmax(xs)", { xs: [1, 9, 3] })).toEqual({ value: 1 });
    expect(evaluate("argmin(xs)", { xs: [4, 9, 3, 8] })).toEqual({ value: 2 });
    expect(evaluate("count(closes) - 1 - argmax(closes)", { closes: [1, 2, 3, 2] })).toEqual({
      value: 1,
    });
    const vol = evaluate("round(stdev(pct_change(c)) * sqrt(252), 2)", {
      c: [10, 10.5, 10.1, 10.8],
    });
    expect("value" in vol && typeof vol.value === "number" && vol.value > 0).toBe(true);
  });

  test("a schema failure tells the model how to rewrite the call", async () => {
    const outcome = await run({ expression: { dd: "(a - b) / b * 100" }, values: { a: 1, b: 2 } }, "c1");
    expect(outcome.failure).toBe("invalid_arguments");
    expect(outcome.output).toContain('Write it as {"expression": "(a - b) / b * 100"');
  });

  test("refuses pct_change on a single number, and a formula placed in values", async () => {
    const input = tool.input.parse({ expression: "pct_change(a)", values: { a: 5 } });
    await expect(tool.run(input, { signal: new AbortController().signal })).rejects.toBeInstanceOf(
      ToolRefusalError,
    );
    const outcome = await run({ expression: "[dd]", values: { dd: "(1 / 2 - 1) * 100" } }, "c2");
    expect(outcome.failure).toBe("invalid_arguments");
    expect(outcome.output).toContain("Write it as");
  });

  test("a formula written as JSON inside the expression string is refused with the hint", async () => {
    const input = tool.input.parse({ expression: '{"dd": "(a - b) / b * 100"}', values: { a: 1, b: 2 } });
    await expect(tool.run(input, { signal: new AbortController().signal })).rejects.toBeInstanceOf(
      ToolRefusalError,
    );
  });
});
