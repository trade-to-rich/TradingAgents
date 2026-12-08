// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * 全系统唯一一张「能力 → 数据源」的对照表。
 *
 * ── 为什么把它做成一张声明式表，而不是散在各处的 if-else ──
 * 换源、加源、停用某个源，都只改这张表，上层（router、tools）一行不动。
 * 这张表也是「谁负责什么」的唯一事实来源——想知道财报从哪来，看这里就够。
 *
 * 现在挂了两个源，都不需要密钥：
 *   · 长桥 — 报价、日线与分钟线、个股新闻。
 *   · FRED / 美国财政部（macro）— 宏观序列：国债收益率、利差、政策利率、通胀、就业、VIX。
 *     走公开 CSV 导出，不用注册也不用 API key。
 *
 * ── 空数组的含义 ──
 * 财报、SEC 文件、公司简介、持股、分红拆股、技术指标、标的搜索、板块筛选、市场总览、
 * 预测市场这十项，现在写的是 []。意思是「当前部署没有数据源」。
 * 但对应的工具仍然注册、仍然出现在模型面前，调用时返回「当前不可用」。
 * 为什么这样设计：工具清单是稳定的，数据源是可插拔的。哪天接上 SEC，模型那边的行为
 * 自动就有了，不用改提示词也不用改工具结构。如果反过来（没源就不给工具），
 * 每接一个源都得改一次工具表，而且模型的行为会随部署环境变化，难以解释。
 */
import type { Capability } from "./capabilities.js";

export type ProviderName = "longbridge" | "macro";

export const ROUTES: { readonly [Name in Capability]: readonly ProviderName[] } = {
  quotes: ["longbridge"],
  priceHistory: ["longbridge"],
  news: ["longbridge"],
  statements: [],
  filings: [],
  profiles: [],
  ownership: [],
  corporateActions: [],
  technicals: [],
  macroSeries: ["macro"],
  instruments: [],
  syntheses: [],
  crossSections: [],
  markets: [],
  predictionMarkets: [],
};
