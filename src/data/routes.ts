// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The one place that says which providers serve each capability, in order.
 *
 * Two providers, both keyless:
 *   · Longbridge (长桥) — quotes, daily/intraday price history, per-symbol news.
 *   · FRED / US Treasury (`macro`) — macro series: Treasury yields, the curve, the policy rate,
 *     inflation, employment, VIX. Public CSV exports, no account and no API key.
 *
 * Still no provider: SEC filings, research syntheses, cross-sectional statements, corporate
 * actions, profiles, instruments and prediction markets. Those report unavailable rather than
 * silently falling back to a foreign service.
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
