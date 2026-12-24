// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 事件参照系工具 recall_episodes 的契约测试：测的是设计约束有没有被代码守住：
 *   · 检索必须先给当前核心因素（factors），只给跌幅会被拒绝
 *   · 同因参照按 nature 分组，分位数不跨性质合并；并发只来自 mixed，不由单因相加
 *   · N 与分布一起输出，N<5 写小样本；不可得维度保留并给覆盖数
 *   · 因素标签是软标签且有覆盖缺口（60/61），结果必须写明
 *   · 低于 8% 入库线时讲清选择偏差并附 5–8% 负样本
 *
 * 跑：npm test
 */
import { describe, expect, test } from "bun:test";
import { recallEpisodesTool } from "../../src/tools/episodes.js";
import { ToolRefusalError } from "../../src/tools/tool.js";

const tool = recallEpisodesTool();

async function recall(args: Record<string, unknown>) {
  const input = tool.input.parse(args);
  const answer = await tool.run(input, { signal: new AbortController().signal });
  if ("text" in answer) throw new Error("recall_episodes never replies in text");
  return answer;
}

function textOf(payload: Parameters<NonNullable<typeof tool.render>>[0]): string {
  const render = tool.render;
  if (!render) throw new Error("recall_episodes has no render");
  return render(payload, { id: "e1", room: 12_000 }).join("\n");
}

describe("recall_episodes", () => {
  test("refuses a depth-only call: current core factors must be identified first", async () => {
    await expect(recall({ drawdown_pct: 9.5 })).rejects.toBeInstanceOf(ToolRefusalError);
    expect(() => tool.input.parse({ drawdown_pct: 9.5, factors: [] })).toThrow();
    await expect(recall({ factors: ["policy_tighten"] })).rejects.toBeInstanceOf(ToolRefusalError);
  });

  test("same-factor reference: N, reached-depth count, shape and label coverage", async () => {
    const answer = await recall({ factors: ["policy_tighten"], drawdown_pct: 9.5 });
    const payload = answer.payload;
    expect(payload.factor_coverage).toEqual({ labelled: 60, total: 61, unlabelled: 1 });
    expect(payload.factor_reference).toHaveLength(1);
    const reference = payload.factor_reference[0];
    expect(reference?.factor).toBe("policy_tighten");
    expect(reference?.n).toBe(17);
    expect(reference?.reached_depth).toBe(15);
    expect(reference?.reached_share_pct).toBe(88.2);
    expect(reference?.median_drawdown_pct).toBe(-11.8);
    expect(reference?.deepest_drawdown_pct).toBe(-32.7);
    expect(reference?.shallowest_drawdown_pct).toBe(-8.5);
    expect(reference?.median_days_peak_to_trough).toBe(17);
    expect(reference?.episodes).toHaveLength(8);
    // 因素分布是「该因素全历史」的，不是按当前深度过滤后的
    expect(reference?.episodes.some((episode) => Math.abs(episode.max_drawdown_pct) < 9.5)).toBe(true);
    expect(answer.provenance.syncs).toBeUndefined();
    expect(answer.provenance.as_of).toBe("2026-11-20");
    expect(answer.provenance.notes?.join(" ")).toContain("Soft factor labels cover 60/61");
  });

  test("small-sample factor carries the small-sample warning", async () => {
    const answer = await recall({ factors: ["liquidity_shock"], drawdown_pct: 9.5 });
    const reference = answer.payload.factor_reference[0];
    expect(reference?.n).toBe(1);
    expect(reference?.reached_depth).toBe(1);
    expect(textOf(answer.payload)).toContain("small sample, individual cases only");
  });

  test("multiple factors: per-factor blocks stay separate and concurrency comes only from mixed", async () => {
    const answer = await recall({ factors: ["policy_tighten", "credit_event"], drawdown_pct: 9.5 });
    const payload = answer.payload;
    expect(payload.factor_reference.map((reference) => reference.factor)).toEqual([
      "policy_tighten",
      "credit_event",
    ]);
    expect(payload.factor_reference[1]?.n).toBe(12);
    expect(payload.factor_reference[1]?.reached_depth).toBe(10);
    expect(payload.concurrent).not.toBeNull();
    expect(payload.concurrent?.n).toBe(1);
    expect(payload.concurrent?.reached_depth).toBe(1);
    expect(payload.concurrent?.median_drawdown_pct).toBe(-12);
    expect(payload.concurrent?.episodes[0]?.id).toBe("leg-2025-10-29");
    const text = textOf(payload);
    expect(text).toContain("never pooled across natures");
    expect(text).toContain("Single-factor medians are not added");
  });

  test("overall shape context is still reported, with N and its own caveat", async () => {
    const answer = await recall({ factors: ["policy_tighten"], drawdown_pct: 9.5, days_since_peak: 10 });
    const payload = answer.payload;
    expect(payload.n).toBe(48);
    expect(payload.stats?.median_drawdown_pct).toBe(-13.95);
    expect(payload.stats?.reached).toEqual({ pct_10: 46, pct_20: 14, pct_30: 7 });
    expect(payload.stats?.by_now?.bottomed).toBe(8);
    expect(payload.stats?.by_now?.still_falling).toBe(40);
    expect(payload.stats?.by_now?.median_extra_days).toBe(26.5);
    const text = textOf(payload);
    expect(text).toContain("all episodes regardless of factor (context only");
    expect(text).toContain("factors identified first: policy_tighten");
  });

  test("keeps unavailable dimensions explicit with coverage", async () => {
    const answer = await recall({ factors: ["policy_tighten"], drawdown_pct: 9.5 });
    const real10 = answer.payload.pre_state.find((dimension) => dimension.field === "real10_level");
    expect(real10?.available).toBe(33);
    expect(real10?.total).toBe(48);

    const old = await recall({ episode_id: "leg-2001-12-06" });
    expect(old.payload.detail?.real10_level).toBeNull();
    expect(old.payload.detail?.nature).toBe("bubble_unwind");
    expect(old.payload.detail?.nature_source).toBe("era_rule");
    expect(textOf(old.payload)).toContain("10Y real yield not available");
  });

  test("restricts to a duration class when asked", async () => {
    const answer = await recall({ factors: ["bubble_unwind"], drawdown_pct: 9.5, window_class: "long" });
    expect(answer.payload.n).toBe(3);
    expect(answer.payload.episodes.every((episode) => episode.duration_class === "long")).toBe(true);
  });

  test("says N=0 instead of inventing a reference when nothing fell that far", async () => {
    const answer = await recall({ factors: ["credit_event"], drawdown_pct: 54 });
    expect(answer.payload.n).toBe(0);
    expect(answer.payload.stats).toBeNull();
    expect(answer.payload.episodes).toEqual([]);
    expect(answer.payload.caveats[0]).toContain("N=0");
    expect(textOf(answer.payload)).toContain("N = 0");
  });

  test("below the 8% entry line: flags the selection and adds the 5-8% negatives", async () => {
    const answer = await recall({ factors: ["policy_tighten"], drawdown_pct: 6 });
    const payload = answer.payload;
    expect(payload.n).toBe(61);
    expect(payload.shallow).toEqual({
      band: "5-8%",
      total: 34,
      reached_depth: 25,
      median_drawdown_pct: -7.1,
      deepest_drawdown_pct: -7.9,
    });
    expect(payload.caveats.join(" ")).toContain("entry line");
    const text = textOf(payload);
    expect(text).toContain("below the 8% line");
    expect(text).toContain("25 reached at least 6%");
  });

  test("opens one episode in full, and refuses an unknown id", async () => {
    const answer = await recall({ episode_id: "leg-2001-12-06" });
    expect(answer.payload.n).toBe(1);
    expect(answer.payload.detail?.max_drawdown_pct).toBe(-53.3);
    expect(answer.payload.detail?.days_peak_to_trough).toBe(211);
    const text = textOf(answer.payload);
    expect(text).toContain("leg-2001-12-06");
    expect(text).toContain("soft reference label");
    expect(text).toContain("limits:");

    await expect(recall({ episode_id: "leg-1900-01-01" })).rejects.toBeInstanceOf(ToolRefusalError);
  });

  test("rendered result stays a reference set, not a forecast", async () => {
    const answer = await recall({
      factors: ["policy_tighten", "credit_event"],
      drawdown_pct: 9.5,
      days_since_peak: 10,
    });
    const text = textOf(answer.payload);
    expect(text).toContain("same-factor reference");
    expect(text).toContain("factor label coverage: 60/61");
    expect(text).toContain("a historical share, not a probability");
    expect(text).toContain("concurrent reference");
    expect(text).toContain("limits:");
    expect(text).toContain("not summed from single factors");
    expect(text).not.toContain("will fall");
  });
});
