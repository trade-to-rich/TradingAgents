---
name: etf-behavior
description: How an ETF has actually behaved as a holding: how closely it tracks what it follows (tracking error, beta, alpha against that index), its volatility and drawdowns through past stress, what it moves with, and its cost. Use it when the user asks about a fund, an ETF or an index rather than one company, or asks whether an ETF is a good way to hold something. It does not cover what is inside the fund.
metadata:
  group: ETFs
---

An ETF is not a company. It has no business, no earnings report and no meaningful P/E of its own, so the questions that fit a stock do not fit it. What a fund's record answers is narrower and more useful: whether it delivers what it claims, what it costs, and what holding it has actually exposed you to.

## The index it follows is the benchmark, not the market

Tracking means copying one specific index. Its benchmark is therefore that index, not the broad market: a Nasdaq-100 fund is measured against the Nasdaq-100, a semiconductor fund against the semiconductor index. Measuring a fund against the market instead answers a different question, how its style differed from the market, which is not tracking at all, and the figure can be several times larger or smaller while carrying the same name. Name the index the fund follows first, then measure against it. When the index itself is what the user asked about (index-review), say which index is meant and give its own record.

## What to measure, in this order

Its record against its index: returns over three months, a year and three years side by side, with tracking error, beta, alpha and information ratio on the same windows. A fund that lags by more than its stated fee, year after year, is not tracking well; one that leads persistently has taken risk the index did not. Say which it is rather than reporting the number alone.

Its risk on the same windows: annualised volatility, the deepest drawdown and when it happened, VaR, and risk-adjusted return. A drawdown is worth explaining by what the holdings share rather than by the chart alone, so state what they have in common, growth or duration or a single country, and say the explanation is an inference.

What it moves with: correlation and beta against the market and against one or two assets the user would not expect it to resemble, because a fund's diversification is only what its correlations allow. A fund highly correlated with the market adds little to a portfolio already holding it.

Its cost, against alternatives: the expense ratio from the profile when it states one, and a same-index alternative where the user is choosing between funds. A fee difference compounds, so give it over a holding period the user names, and say plainly when the fee is not stated rather than assuming one.

## Where this data stops

The holdings inside a fund, their weights, sector breakdown and concentration, are not served by the tools here. Say that plainly when a question turns on them, and do not infer weights from a fund's name or from its largest companies' sizes. What can be said without weights is done in etf-vs-holdings, by comparing the fund with a few holdings the user already knows it contains.

Valuation does not apply to a fund in the way it applies to a company: aggregate P/E is an arithmetic consequence of the holdings and does not forecast the fund's return. When the user asks whether a fund is expensive, say what the level is, say it reflects the holdings' prices, and send the valuation question to the holdings themselves through relative-valuation.
