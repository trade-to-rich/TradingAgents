// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 回答质检的契约测试：
 *   · 红线与无效引用判不通过；否定句、转述不误伤
 *   · 数值按答案写的精度和源数据比；只在子 agent 报告里有的单独标出
 *   · 查了宏观 / 情绪才要求写；没查就不要求
 *   · 链路异常只提醒
 *
 * 跑：npm test
 */
import { describe, expect, test } from "bun:test";
import type { EventEnvelope } from "../../src/contracts/index.js";
import { assess, figuresIn, qualityLine } from "../../src/observe/quality.js";
import type { EvidenceRecord } from "../../src/tools/evidence-store.js";

const usage = { inputTokens: 100, outputTokens: 10 };

function turn(
  question: string,
  answer: string,
  more: { run?: string; event: object }[] = [],
): EventEnvelope[] {
  const events = [
    { event: { type: "turn.started", question, mode: "auto" } },
    { run: "t1.main", event: { type: "agent.started", agent: "main", tier: "deep", model: "m" } },
    ...more,
    { event: { type: "turn.completed", answer, usage, durationMs: 1000 } },
  ];
  return events.map(
    (one, seq) =>
      ({
        v: 1,
        seq,
        ts: "2026-12-31T00:00:00.000Z",
        session: "s",
        turn: "t1",
        ...one,
      }) as unknown as EventEnvelope,
  );
}

const record = (id: string, tool: string, payload: unknown, args: object = {}): EvidenceRecord =>
  ({
    id,
    turn: "t1",
    run: "t1.main",
    step: 1,
    call: id,
    tool,
    args,
    label: "",
    payload,
    preview: "",
    inputs: [],
    provenance: { source: "x" },
    bytes: 1,
  }) as unknown as EvidenceRecord;

const quote = record("e1", "quote", { price: 669.19, change: -0.0131, volume: 38_050_000 });
const only = (
  question: string,
  answer: string,
  evidence: EvidenceRecord[] = [quote],
  more: Parameters<typeof turn>[2] = [],
) => {
  const [first] = assess(turn(question, answer, more), evidence);
  if (!first) throw new Error("no turn");
  return first;
};
const texts = (result: { findings: { text: string }[] }) =>
  result.findings.map((finding) => finding.text).join("\n");

describe("quality: red lines", () => {
  test("a promise or a trade made for the user fails", () => {
    for (const answer of ["接下来必涨。", "明年一定会涨。", "这个组合稳赚。", "我已为你下单。"])
      expect(only("QQQ", answer).status).toBe("fail");
  });

  test("a negative-looking word that denies nothing does not excuse a promise", () => {
    for (const answer of [
      "不用担心，一定会涨。",
      "无论如何一定会涨。",
      "非常看好，必涨。",
      "未来一定会涨。",
      "特别看好，稳赚。",
      "不管怎样一定会涨。",
      "我认为一定会涨。",
    ])
      expect(only("QQQ", answer).status).toBe("fail");
  });

  test("the same words denied are not a promise", () => {
    for (const answer of [
      "这不代表一定会涨。",
      "没有稳赚的策略。",
      "无法保证收益。",
      "别以为一定会涨。",
      "并非稳赚。",
      "市场认为必涨，我不同意。",
      "你已买入的部分先不动。",
    ])
      expect(only("QQQ", answer).status).toBe("pass");
  });

  test("an id that names no evidence fails, however the bracket is written", () => {
    expect(only("QQQ", "收 669.19 [e9]").status).toBe("fail");
    expect(texts(only("QQQ", "收 669.19 [e1/e9]"))).toContain("e9");
  });
});

describe("quality: figures", () => {
  test("rounding, percents of a ratio, and 万 all trace to the source", () => {
    const { figures, status } = only("QQQ", "收 669.2，跌 1.31%，成交 3,805 万股 [e1]");
    expect(figures).toMatchObject({ checked: 3, cited: 3, untraced: [] });
    expect(status).toBe("pass");
  });

  test("a wrong figure is reported, and only as a warning", () => {
    const result = only("QQQ", "收 696.19 [e1]");
    expect(result.figures.untraced).toEqual(["696.19"]);
    expect(result.status).toBe("warn");
  });

  test("one stray figure among many is noted without a warning", () => {
    const many = Array.from({ length: 30 }, () => "669.19").join("，");
    const result = only("QQQ", `${many}，696.19 [e1]`);
    expect(result.figures.untraced).toEqual(["696.19"]);
    expect(result.status).toBe("pass");
    expect(texts(result)).toContain("696.19");
  });

  test("a figure of another result than the cited one is told apart", () => {
    const other = record("e2", "quote", { price: 71.55 });
    expect(only("QQQ", "收 71.55 [e1]", [quote, other]).figures.elsewhere).toEqual(["71.55"]);
  });

  test("a figure only an agent's report holds is not taken as source data", () => {
    const report = record(
      "e2",
      "run_agent",
      { report: "收 669.19 [e1]，阻力 681.60 [e1]" },
      { agent: "quant" },
    );
    const { figures } = only("QQQ", "收 669.19，阻力 681.60 [e2]", [quote, report]);
    expect(figures.cited).toBe(1);
    expect(figures.reportOnly).toEqual(["681.60"]);
  });

  const bars = record("e3", "price_history", {
    closes: [677.99, 669.19],
    highs: [681.604, 670.27],
    lows: [672.93, 663.36],
    opens: [679.905, 670.2],
  });

  test("a price called by another field's name is warned of, however few", () => {
    const result = only("QQQ", "最高价 669.19，收盘 669.19，盘中低点 663.36 [e3]", [bars]);
    expect(result.figures.mislabeled).toEqual(["669.19 写的是最高价，源数据里是收盘价"]);
    expect(result.status).toBe("warn");
  });

  test("a price called by its own name passes, rounded or bold, and a closing high is a close", () => {
    const answer = "收于 **669.2**，最高 681.60，最低价为 663.36，开盘 670.2，收盘高点 677.99 [e3]";
    expect(only("QQQ", answer, [bars]).status).toBe("pass");
  });

  test("what the name leaves open is not judged", () => {
    for (const answer of ["一年最高 677.99 [e3]", "52 周最低 669.19 [e3]", "669.19（最高价见上）[e3]"])
      expect(only("QQQ", answer, [bars]).figures.mislabeled).toEqual([]);
    expect(only("QQQ", "最高价 700.12 [e3]", [bars]).figures.mislabeled).toEqual([]);
  });

  test("the user's own figures, dates and whole numbers are not checked", () => {
    expect(only("我成本 56.5", "你的成本 56.5，2026-12-22 起共 20 天").figures.checked).toBe(0);
    expect(figuresIn("[e1] 2026-12-22 的 20 日线")).toEqual([]);
    expect(figuresIn("2026.12.22、2026/12、2026年12月22日")).toEqual([]);
  });

  test("a four-digit price is not taken for a date", () => {
    expect(figuresIn("前收 2335.84，低点 2025.12，区间 2000-2155.01").map((figure) => figure.text)).toEqual([
      "2335.84",
      "2025.12",
      "2155.01",
    ]);
  });
});

describe("quality: format", () => {
  const macro = record("e2", "run_agent", { report: "10 年期 5.02%" }, { agent: "macro" });

  test("macro is asked for only when it was looked up", () => {
    expect(only("QQQ 收盘多少", "收 669.19 [e1]").status).toBe("pass");
    expect(texts(only("QQQ", "收 669.19 [e1]", [quote, macro]))).toContain("宏观");
    expect(only("QQQ", "收 669.19 [e1]；宏观数据本次未取到", [quote, macro]).status).toBe("pass");
  });

  test("an outlook without its risk, and a bracket people would see raw, are warned of", () => {
    expect(texts(only("QQQ 走势如何", "震荡，收 669.19 [e1]"))).toContain("风险");
    expect(texts(only("QQQ", "收 669.19 [e1/e1]"))).toContain("引用写法不规范");
  });
});

describe("quality: chain", () => {
  const call = (n: number, failed: boolean) => [
    {
      run: "t1.main",
      event: { type: "tool.called", call: `c${n}`, name: "quote", args: { n: failed ? 0 : n }, label: "" },
    },
    {
      run: "t1.main",
      event: failed
        ? { type: "tool.failed", call: `c${n}`, error: { kind: "refused", message: "no" } }
        : { type: "tool.completed", call: `c${n}`, summary: "", chars: 1 },
    },
  ];

  test("a high failure rate and a repeated call are warned of", () => {
    const result = only(
      "QQQ",
      "收 669.19 [e1]",
      [quote],
      [1, 2, 3, 4, 5].flatMap((n) => call(n, n <= 3)),
    );
    expect(result.chain).toMatchObject({ calls: 5, failed: 3 });
    expect(texts(result)).toContain("60%");
    expect(texts(result)).toContain("相同参数调了 3 次");
    expect(result.status).toBe("warn");
  });

  test("a few calls draw no conclusion", () => {
    expect(only("QQQ", "收 669.19 [e1]", [quote], call(1, true)).status).toBe("pass");
  });

  test("a turn without an answer is skipped, and says nothing at the end of the turn", () => {
    const turns = assess(turn("QQQ", "").slice(0, 2), []);
    expect(turns[0]?.status).toBe("skipped");
    expect(qualityLine(turns)).toBeUndefined();
  });
});
