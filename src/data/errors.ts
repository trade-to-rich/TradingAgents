// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import type { DataErrorKind } from "../contracts/index.js";

/**
 * 数据源答不上来的原因，按「调用方该怎么反应」分类——这个分类方式是刻意的：
 * 分类的标准不是「技术上出了什么错」，而是「上层该继续还是该停」。
 *
 * ── 前六类：换下一个源试试 ──
 * - not_configured：没配凭据；或者（code 为 capability_unavailable）当前部署根本没有源提供这项数据。
 *   不发出请求，直接换下一个源。
 * - rejected：凭据被拒或没权限。换下一个源。
 * - quota：当天配额用完，到 resetsAt 才恢复。换下一个源。
 * - rate_limited：当前请求太密，retryAfterMs 后再来。换下一个源。
 * - unavailable：源挂了，或者返回了读不懂的格式。换下一个源。
 * - unsupported：这个源不服务这个标的/市场/周期/日期（但另一个源可能服务）。换下一个。
 *
 * ── 后五类：不再往下试 ──
 * - no_data：这个源对这次请求没有答案。这不是故障，而是关于市场本身的一个事实（真的没有这只票）。停。
 * - invalid：请求本身得改（标的说不清、日期区间不对）。告诉模型去改。
 * - conflict：会话追加的起点超出了已存内容的末尾。从 size 处重发。
 * - diverged：另一个写入者把会话接成了另一个样子。从 size 处开一个新分支。
 * - full：账户存储额度用完（剩 remainingBytes）。停止写入。
 *
 * ── 一条铁律 ──
 * 数据源或网络传输的故障，绝不能报成「市场上就是没有」。这两件事对用户的意义完全不同：
 * 前者是「再试一次」，后者是「这只票不存在」。混为一谈会让模型编出错误的结论。
 */
export type { DataErrorKind };

/** 错误的附加细节。调用方据此决定怎么重试、以及提示什么。 */
export type DataErrorDetails = {
  /** 是哪个源报的错，用于在最终答案里注明来源。 */
  source: string;
  status?: number;
  code?: string;
  retryAfterMs?: number;
  resetsAt?: string;
  size?: number;
  /** The storage still free when the allowance is full. */
  remainingBytes?: number;
  /** 源自己给的建议：稍后再问、永远别问、或者换个请求再问。比我们自己猜更准。 */
  retry?: "later" | "never" | "change_request";
  /** 标的代码有歧义时，候选项放这里，让模型拿着候选去问用户或自己挑。 */
  candidates?: { symbol: string; name: string }[];
};

/**
 * 这些 code 的报错说的是「这个标的现在的状态」（已退市、覆盖结束），
 * 而不是「这次请求失败了」。所以它们在回退提示里要被特殊处理：
 * 不能把「它已经退市了」写进一条针对过去某天的说明里，否则会误导。
 */
export const LISTING_STATE_CODES: ReadonlySet<string> = new Set(["delisted"]);

/**
 * 数据层的统一错误。为什么要一个专门的类而不是抛普通 Error：
 * 上层要按 kind 做不同处理（换源、重试、提示模型），靠字符串匹配不可靠，
 * 靠 instanceof 才稳。details 里带的信息最终会被翻译成模型能读的一句话。
 */
export class DataError extends Error {
  override readonly name = "DataError";

  constructor(
    readonly kind: DataErrorKind,
    message: string,
    readonly details: DataErrorDetails,
  ) {
    super(message);
  }
}
