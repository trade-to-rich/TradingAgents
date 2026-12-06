// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The one place that says which providers serve each capability, in order.
 *
 * This deployment is mainland-China reachable end to end: Longbridge (长桥) serves quotes, daily
 * price history and per-symbol news. It has no counterpart for SEC filings, research syntheses,
 * macro series, cross-sectional statements, corporate actions, profiles, instruments or prediction
 * markets, so those capabilities have no provider and report themselves as unavailable rather than
 * silently falling back to a foreign service.
 */
import type { Capability } from "./capabilities.js";

export type ProviderName = "longbridge";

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
  macroSeries: [],
  instruments: [],
  syntheses: [],
  crossSections: [],
  markets: [],
  predictionMarkets: [],
};
