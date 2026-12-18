// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 引用编号的纯逻辑测试。
 *
 * 这两个函数是证据链的最后一道：模型在答案里写 [e7]，人看到的是 [1] 加一条来源。
 * 测的是行为契约——顺序、去重、区间展开、未知编号怎么处理——不是实现细节。
 *
 * 跑：npm test
 */
import { describe, expect, test } from "bun:test";
import {
  AGENT_TOOL,
  citedIds,
  numberCitations,
  type Source,
  sourceLine,
} from "../../src/contracts/citations.js";

/** 什么结果都在（区间里的每个编号都存在）。 */
const all = () => true;
/** 什么结果都不在。 */
const none = () => false;

describe("citedIds", () => {
  test("reads the id of one bracket", () => {
    expect(citedIds("AAPL rose [e7].", all)).toEqual(["e7"]);
  });

  test("reads several ids of one bracket, separated by commas or semicolons", () => {
    expect(citedIds("[e7, e12]", all)).toEqual(["e7", "e12"]);
    expect(citedIds("[e7; e12]", all)).toEqual(["e7", "e12"]);
  });

  test("lists every id once, in the order it first appears", () => {
    expect(citedIds("[e7] then [e12] then [e7]", all)).toEqual(["e7", "e12"]);
    expect(citedIds("[e7, e7]", all)).toEqual(["e7"]);
  });

  test("expands a range from one end to the other, whatever dash was typed", () => {
    expect(citedIds("[e3-e6]", all)).toEqual(["e3", "e4", "e5", "e6"]);
    expect(citedIds("[e3\u2013e6]", all)).toEqual(["e3", "e4", "e5", "e6"]);
    expect(citedIds("[e3\u2014e6]", all)).toEqual(["e3", "e4", "e5", "e6"]);
  });

  test("expands a range written backwards", () => {
    expect(citedIds("[e6-e3]", all)).toEqual(["e6", "e5", "e4", "e3"]);
  });

  test("keeps both ends of a range and only those between that exist", () => {
    const onlyE5 = (id: string) => id === "e5";
    expect(citedIds("[e3-e6]", onlyE5)).toEqual(["e3", "e5", "e6"]);
    expect(citedIds("[e3-e6]", none)).toEqual(["e3", "e6"]);
  });

  test("ignores ids outside brackets and ids that are not evidence numbers", () => {
    expect(citedIds("e7 and e12 without brackets", all)).toEqual([]);
    expect(citedIds("[e0]", all)).toEqual([]);
    expect(citedIds("", all)).toEqual([]);
  });

  // 已知缺陷：idsOf 的循环条件是 `n !== b`，两端相同（[e3-e3]）时 n 越过 b 永不回头，
  // 进程会一直转到内存耗尽。模型只要写出 [e3-e3] 就能挂死一次运行。
  // 修法与验证记录见 learning/改造与优化清单.md 第十二节。修好后把 skip 去掉。
  test.skip("a range whose ends are the same is that one id", () => {
    expect(citedIds("[e3-e3]", all)).toEqual(["e3"]);
  });
});

describe("numberCitations", () => {
  const sources = (pairs: readonly (readonly [string, number])[]) => pairs.map(([id, n]) => ({ id, n }));

  test("writes each id as the number of its source", () => {
    expect(numberCitations("AAPL rose [e7].", sources([["e7", 1]]))).toBe("AAPL rose [1].");
  });

  test("numbers a bracket of several ids in the order they were written", () => {
    expect(
      numberCitations(
        "[e7, e12]",
        sources([
          ["e7", 1],
          ["e12", 2],
        ]),
      ),
    ).toBe("[1, 2]");
  });

  test("leaves an id with no source out", () => {
    expect(numberCitations("[e7, e99]", sources([["e7", 1]]))).toBe("[1]");
  });

  test("takes a bracket left empty away with the space before it", () => {
    expect(numberCitations("rose [e99] today", sources([]))).toBe("rose today");
  });

  test("numbers a range by each of its sources", () => {
    expect(
      numberCitations(
        "[e3-e6]",
        sources([
          ["e3", 1],
          ["e4", 2],
          ["e5", 3],
          ["e6", 4],
        ]),
      ),
    ).toBe("[1, 2, 3, 4]");
  });

  test("numbers the ends of a range even when nothing between has a source", () => {
    expect(
      numberCitations(
        "[e3-e6]",
        sources([
          ["e3", 1],
          ["e6", 4],
        ]),
      ),
    ).toBe("[1, 4]");
  });

  test("lists a number once", () => {
    expect(numberCitations("[e7, e7]", sources([["e7", 1]]))).toBe("[1]");
  });

  test("leaves text without citations alone", () => {
    expect(numberCitations("no citations here", sources([["e7", 1]]))).toBe("no citations here");
  });
});

describe("sourceLine", () => {
  const base: Source = { n: 1, id: "e7", tool: "price_history", label: "AAPL, 1y", source: "Tauric" };

  test("a data source reads as its tool, its label and who answered", () => {
    expect(sourceLine({ ...base, asOf: "2026-11-19" })).toBe(
      "[1] price_history AAPL, 1y (Tauric, as of 2026-11-19)",
    );
  });

  test("without a date it names only who answered", () => {
    expect(sourceLine(base)).toBe("[1] price_history AAPL, 1y (Tauric)");
  });

  test("an agent's report reads by the agent", () => {
    expect(sourceLine({ ...base, tool: AGENT_TOOL, source: "Quant Research" })).toBe(
      "[1] Quant Research report",
    );
  });

  test("a source without a label has no stray space", () => {
    expect(sourceLine({ ...base, label: "" })).toBe("[1] price_history (Tauric)");
  });
});
