// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 一轮对话涉及的日期，连星期一起写出来，让模型直接读，而不是自己推算。
 *
 * 为什么要这么喂：模型算星期几经常错，而「某天是周几」会影响它对
 * 「这天是不是交易日」「数据是不是隔了个周末」的判断。与其让它推，不如直接给。
 * 统一用 UTC 日期（YYYY-MM-DD），避免跨时区时同一天被算成两天。
 */
import { withWeekday } from "../contracts/index.js";

const DAYS_BEFORE = 7;

function named(day: Date): string {
  return withWeekday(day.toISOString().slice(0, 10));
}

function before(day: Date): string {
  return Array.from({ length: DAYS_BEFORE }, (_, i) =>
    named(new Date(day.getTime() - (i + 1) * 86_400_000)),
  ).join(", ");
}

/** 生成某一轮要用的那行日期文本（按 now 的 UTC 日期算）。 */
export function calendarContext(now: Date): string {
  const today = new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  return `Calendar (UTC): today is ${named(today)}. The ${DAYS_BEFORE} days before: ${before(today)}.`;
}
