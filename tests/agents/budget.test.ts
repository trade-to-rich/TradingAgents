// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 上下文预算与裁剪的纯逻辑测试。
 *
 * 这四个函数决定「请求会不会被服务商拒」「腾地方会不会把数据弄丢」。
 * 测的是契约，不是实现：
 *   · 估算的两个方向都往保守走（新增按 2 字符/token，腾掉的按 4 算）
 *   · 裁剪只换 output、不动消息结构——工具调用与结果靠 callId 成对，删消息会被服务商 400
 *   · 三类东西永远不动：子 agent 的报告、没编号的结果、模型还没看到的最新结果
 *   · 腾完必须丢掉后续轮次的 replay 与推理，否则签名对不上旧内容
 *
 * 跑：npm test
 */
import { describe, expect, test } from "bun:test";
import {
  elideOldest,
  estimateTokens,
  fitToWindow,
  type Measured,
  requestChars,
} from "../../src/agents/budget.js";
import { AGENT_TOOL } from "../../src/contracts/citations.js";
import { CONTEXT } from "../../src/contracts/limits.js";
import type { AssistantPart, Message, ToolOutcome, ToolSpec } from "../../src/contracts/model.js";

/** 一条够长、可以被腾掉的结果：首行是「编号 + 工具 + 标的」，后面是数据。 */
const long = (evidence: string, name = "price_history") =>
  `[${evidence}] ${name} QQQ, 1y\n${"x".repeat(600)}`;

/** 一条工具结果。`over` 里没给的字段用默认：带编号、够长、可腾。 */
function outcome(
  callId: string,
  over: { name?: string; output?: string; evidence?: string; elided?: true } = {},
): ToolOutcome {
  const base: ToolOutcome = {
    callId,
    name: over.name ?? "price_history",
    output: over.output ?? long(`e${callId}`),
    evidence: over.evidence ?? `e${callId}`,
  };
  return over.elided ? { ...base, elided: true } : base;
}

const tool = (...results: ToolOutcome[]): Message => ({ role: "tool", results });

const resultsOf = (message: Message | undefined): ToolOutcome[] => {
  if (message?.role !== "tool") throw new Error("expected a tool message");
  return message.results;
};

const partsOf = (message: Message | undefined): AssistantPart[] => {
  if (message?.role !== "assistant") throw new Error("expected an assistant message");
  return message.parts;
};

const setAside = (messages: readonly Message[]): ToolOutcome[] =>
  messages.flatMap((message) => (message.role === "tool" ? message.results : [])).filter((r) => r.elided);

/** 四条结果，最后一条是模型还没看到的。 */
const fourResults = (): Message[] => [
  { role: "user", text: "q" },
  tool(outcome("1")),
  { role: "assistant", parts: [{ type: "text", text: "next" }] },
  tool(outcome("2")),
  { role: "assistant", parts: [{ type: "text", text: "next" }] },
  tool(outcome("3")),
  tool(outcome("4")),
];

const fits = (messages: Message[], window: number): boolean =>
  estimateTokens(requestChars("S", messages, []), 100) <= window;

describe("requestChars", () => {
  test("counts the system, the messages and the tools as they are sent", () => {
    const messages: Message[] = [{ role: "user", text: "hi" }];
    const tools: ToolSpec[] = [{ name: "t", description: "d", inputSchema: { type: "object" } }];
    expect(requestChars("S", messages, tools)).toBe(
      "S".length + JSON.stringify(messages).length + JSON.stringify(tools).length,
    );
  });
});

describe("estimateTokens", () => {
  test("without a measurement it estimates the whole request", () => {
    expect(estimateTokens(1000, 100)).toBe(
      Math.ceil(1000 / CONTEXT.charsPerToken) + 100 + CONTEXT.marginTokens,
    );
  });

  test("with a measurement it counts only what was added", () => {
    const last: Measured = { inputTokens: 500, chars: 1000 };
    expect(estimateTokens(1200, 100, last)).toBe(500 + 100 + 100 + CONTEXT.marginTokens);
  });

  test("what was freed counts for less than what was added", () => {
    const last: Measured = { inputTokens: 500, chars: 1000 };
    expect(estimateTokens(800, 100, last)).toBe(500 - 50 + 100 + CONTEXT.marginTokens);
  });

  test("adding text costs twice what removing the same text saves", () => {
    // 刻意的不对称：新增按 2 字符/token（宁可高估），腾掉的按 4 算（宁可少算省下的）。
    // 这条不变量一旦被改坏，要么被服务商拒，要么过度裁剪。
    const last: Measured = { inputTokens: 500, chars: 1000 };
    const input = (chars: number) => estimateTokens(chars, 0, last) - CONTEXT.marginTokens;
    expect(input(1200) - last.inputTokens).toBe(2 * (last.inputTokens - input(800)));
  });

  test("keeps the same margin whatever the output allowance", () => {
    expect(estimateTokens(1000, 300) - estimateTokens(1000, 100)).toBe(200);
  });
});

describe("elideOldest", () => {
  test("sets the oldest result aside, keeps its first line and its id", () => {
    const messages: Message[] = [tool(outcome("1")), tool(outcome("2"))];
    const saved = elideOldest(messages);
    const first = resultsOf(messages[0])[0];

    expect(saved).toBeGreaterThan(0);
    expect(first?.elided).toBe(true);
    expect(first?.evidence).toBe("e1");
    expect(first?.output).toContain("[e1] price_history QQQ, 1y");
    expect(first?.output).toContain("cut to fit the context");
    expect(first?.output.length).toBeLessThan(long("e1").length);
  });

  test("never sets aside the result the model has not seen yet", () => {
    const messages: Message[] = [{ role: "user", text: "q" }, tool(outcome("1"))];
    expect(elideOldest(messages)).toBe(0);
    expect(resultsOf(messages[1])[0]?.elided).toBeUndefined();
  });

  test("leaves an agent's report alone", () => {
    const messages: Message[] = [
      tool(outcome("1", { name: AGENT_TOOL, output: long("e1", AGENT_TOOL) })),
      tool(outcome("2")),
    ];
    expect(elideOldest(messages)).toBe(0);
  });

  test("leaves a result without an evidence id alone", () => {
    const messages: Message[] = [
      tool(outcome("1", { output: "x".repeat(600), evidence: "" })),
      tool(outcome("2")),
    ];
    // evidence 为空串时 Boolean("") 为 false，等同于没有编号
    expect(elideOldest(messages)).toBe(0);
  });

  test("leaves a result too short to be worth setting aside alone", () => {
    const short = "x".repeat(CONTEXT.minElidedChars - 1);
    const messages: Message[] = [tool(outcome("1", { output: short })), tool(outcome("2"))];
    expect(elideOldest(messages)).toBe(0);
  });

  test("sets aside a result that is exactly long enough", () => {
    const exact = "x".repeat(CONTEXT.minElidedChars);
    const messages: Message[] = [tool(outcome("1", { output: exact })), tool(outcome("2"))];
    expect(elideOldest(messages)).toBeGreaterThan(0);
  });

  test("does not set the same result aside twice", () => {
    const messages: Message[] = [tool(outcome("1")), tool(outcome("2")), tool(outcome("3"))];
    expect(elideOldest(messages)).toBeGreaterThan(0);
    expect(elideOldest(messages)).toBeGreaterThan(0);
    expect(elideOldest(messages)).toBe(0);
    expect(setAside(messages).map((r) => r.callId)).toEqual(["1", "2"]);
  });

  test("drops the replay and the reasoning of every later turn", () => {
    // 推理签名签的是「模型看到的那段历史」。前面的内容被换掉，签名就对不上了，
    // 原样发回去会被服务商拒。所以腾完必须清掉后面所有轮次的签名与推理。
    const messages: Message[] = [
      tool(outcome("1")),
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "think", replay: { openai: { signature: "a" } } },
          { type: "text", text: "ok", replay: { openai: { signature: "b" } } },
        ],
      },
      tool(outcome("2")),
    ];
    elideOldest(messages);
    expect(partsOf(messages[1])).toEqual([{ type: "text", text: "ok" }]);
  });

  test("keeps the reasoning text but not the signature when asked to", () => {
    const messages: Message[] = [
      tool(outcome("1")),
      {
        role: "assistant",
        parts: [
          { type: "reasoning", text: "think", replay: { openai: { signature: "a" } } },
          { type: "text", text: "ok", replay: { openai: { signature: "b" } } },
        ],
      },
      tool(outcome("2")),
    ];
    elideOldest(messages, { keepReasoning: true });
    expect(partsOf(messages[1])).toEqual([
      { type: "reasoning", text: "think" },
      { type: "text", text: "ok" },
    ]);
  });

  test("keeps every message and every call id, so no pair is broken", () => {
    const messages: Message[] = [
      { role: "user", text: "q" },
      tool(outcome("1")),
      { role: "assistant", parts: [{ type: "tool-call", callId: "1", name: "price_history", args: {} }] },
      tool(outcome("2")),
    ];
    const shape = messages.map((m) => (m.role === "tool" ? m.results.map((r) => r.callId) : m.role));
    elideOldest(messages);
    const after = messages.map((m) => (m.role === "tool" ? m.results.map((r) => r.callId) : m.role));
    expect(after).toEqual(shape);
  });
});

describe("fitToWindow", () => {
  test("does nothing when the request already fits", () => {
    const messages = fourResults();
    expect(fitToWindow(1_000_000, "S", messages, [], 100)).toBe(0);
    expect(setAside(messages)).toEqual([]);
  });

  test("sets results aside until the request fits", () => {
    const messages = fourResults();
    const window = estimateTokens(requestChars("S", messages, []), 100) - 400;
    const elided = fitToWindow(window, "S", messages, [], 100);

    expect(elided).toBeGreaterThan(0);
    expect(fits(messages, window)).toBe(true);
  });

  test("returns how many results it set aside", () => {
    const messages = fourResults();
    const window = estimateTokens(requestChars("S", messages, []), 100) - 400;
    const elided = fitToWindow(window, "S", messages, [], 100);
    expect(setAside(messages).length).toBe(elided ?? 0);
  });

  test("never sets aside the newest result, however small the window", () => {
    const messages = fourResults();
    expect(fitToWindow(100, "S", messages, [], 100)).toBeUndefined();
    expect(resultsOf(messages[messages.length - 1])[0]?.elided).toBeUndefined();
  });

  test("gives up when nothing more can be set aside", () => {
    // undefined 是给 loop.ts 的明确信号：上下文实在太大，直接以 context 错误结束，
    // 而不是反复重试同一个注定失败的请求。
    const messages = fourResults();
    expect(fitToWindow(100, "S", messages, [], 100)).toBeUndefined();
  });
});
