---
name: drawdown-reference
description: Use when a QQQ or Nasdaq-100 drawdown is under way, or the user asks how far similar past declines went. How to identify the current core factors first from news, macro and price evidence, measure the drawdown, call recall_episodes with those factors, and write the same-factor historical reference set with its sample size N, label coverage and limits instead of a forecast.
metadata:
  group: Risk
---

A drawdown question is a reference question before it is a judgment question, and the reference is only similar if the mechanism is similar. A 10% decline caused by rates is not the same event as a 10% decline caused by a credit shock: their historical shapes, recovery paths and tails differ. So the order is fixed: identify the current core factors first, then retrieve the historical episodes that carry the same factors, and only then compare shape and size.

## When to pull the reference set

Call recall_episodes when QQQ (or the Nasdaq-100, with QQQ named as the proxy) is in a decline worth measuring: roughly 3% to 5% or more below its recent high, or after a single session of -2.5% or worse, or after VIX rises 20% or more in a day. Also call it when the user asks how deep past declines of this kind went, how long they took to bottom, or what happened after a similar drop. Do not call it for flat markets, for other indices or single stocks, or for a forecast question with no decline in progress.

## Step 1: identify the current core factors before any retrieval

Read the evidence that explains this decline, then name one to three factors. Use the taxonomy the tool accepts: policy_tighten (rates, real yields, central-bank tightening), trade_policy (tariffs, trade, export controls), exogenous_shock (pandemic, war, geopolitics, disaster), bubble_unwind (valuation bubble unwinding), earnings_reset (earnings or guidance reset without a bubble backdrop), credit_event (credit spreads widening, bank or sovereign credit), liquidity_shock (mechanical deleveraging, vol-target or carry unwind), mixed (several mechanisms together), other (a factor outside this list, or genuinely unclear). Ground each factor in dated figures or named events: 10Y and real yields over 60 sessions, BAA10Y or HY spreads, VIX and its daily change, sector earnings or guidance, policy announcements and tariff dates. If the evidence does not support a factor, do not invent one: use other and say the driver is not identified. If two mechanisms are clearly both operating, pass both; the tool keeps them separate and reports concurrency only from genuinely mixed historical episodes. Always tell the user which factors you identified and why before showing the reference set.

## Step 2: measure the current shape

Take daily bars from price_history over at least a year, find the recent running peak close and the latest close, and compute the drawdown with calc: (latest / peak - 1) * 100. Count trading sessions since the peak date. Do not eyeball either number and do not take a drawdown figure from a headline. Pass drawdown_pct as a positive percent (9.5 for a 9.5% drop) and days_since_peak; drawdown_pct is the latest close against the peak, not the deepest close already reached earlier in the decline (if the trough was deeper, report that separately). Use window_class main or long only when the user asks about one duration class.

Call calc with a bare expression string (or a list of strings) and keep the series in `values`, for example: `{"expression": ["(closes[-1] / max(closes) - 1) * 100", "count(closes) - 1 - argmax(closes)"], "values": {"closes": {"ref": "e2", "path": "closes"}}}`. An object or a formula placed inside `values` is refused.

## Step 3: read the result correctly

Every distribution is per factor and carries its N: the number of labelled historical episodes with that factor over the whole record, and how many of those reached at least the current depth. That reached count is a historical share, not a probability: say "15 of 17 labelled policy_tighten episodes reached 9.5%" rather than "an 88% chance". When a factor's N is below five, say these are individual cases. When N is zero, say no labelled episode carries this factor; do not treat that as no risk.

The block labelled "all episodes regardless of factor" is shape context only. Never present it as the same-factor distribution; the tool separates them because natures are not pooled. Quantiles are never added across natures. When two factors are given, the concurrent block contains only episodes labelled mixed (any multi-mechanism episode, not necessarily this exact pair); never add two single-factor medians together. The pre-peak macro block is labelled with its coverage: a dimension reading not available (such as real yields before 2003) stays in the answer as not available rather than being dropped.

Factor labels are soft reference labels taken from the legacy taxonomy and historical record, not verified point-in-time causes; coverage is stated in the result (unlabelled episodes cannot be matched by factor). Say this once when the reference set matters, and mark the factor identification itself as your judgment rather than a measured fact. Note also that the cause can change mid-decline; if the evidence shifts, call recall_episodes again with the new factor set.

## How to write it in the answer

State the current shape and the identified factors with their evidence first. Then the same-factor reference per factor: N, how many reached this depth, median and range of max drawdown, median time to trough, and the nearest-depth episodes. Add the concurrent block if more than one factor was given. Then what differs between now and those episodes on the pre-peak state (rates direction, spread, positioning), naming each as a difference rather than a cause. Then limits: label coverage, small samples, unlabelled history. Any view follows and is marked as an inference. Never write that this time it will fall as far, never use the historical median as a target or a stop, and never turn N episodes into a probability.

## Where this data stops

The set covers QQQ adjusted daily closes from 1999 to the dataset's last close and episodes that reached an 8% peak-to-trough decline. A current decline below 8% gets the entry-line caveat: the matched episodes are the ones that went on to 8%, and the 5% to 8% band is counted only as a negative comparison. It does not cover other indices, intraday moves, future events, or declines under 5% at all. The second-leg flag is not reported while its definition is being revised; do not cite it. If the dataset file cannot be read the tool says so: report that the reference set is unavailable rather than substituting a rough count from memory.
