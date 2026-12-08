---
name: etf-vs-holdings
description: Whether holding a fund is actually different from holding a few of the stocks inside it: the fund side by side with the largest holdings the user names, their returns, volatility and how closely they move together, and what the fund adds that those stocks do not. Use it when the user asks whether an ETF is worth it over buying its big names, or whether a fund is really diversified.
metadata:
  group: ETFs
---

A fund sells diversification. Whether it delivers depends on how much of its movement comes from a handful of names, and that can be answered without the fund's published weights: compare the fund with the holdings the user already knows it contains, and let the comparison say whether the rest of the fund is doing meaningful work.

## Only compare holdings the user names or the fund plainly contains

Never assert a fund's weights. The weights are not served by the tools here, and a fund's name does not tell them. Take the holdings from the user (QQQ and its largest names, say) or from what the fund is widely known to hold, and say which ones were used. When the user asks for a concentration figure, answer that the weights are not available and give the comparison instead, which measures the same thing from price history.

## What the comparison measures

Returns over three months, a year and three years for the fund and for each holding, side by side, so the gap is visible. Then how closely each holding moves with the fund: correlation and beta against the fund, on the dates they share. A holding at a beta near one and a correlation near one is the fund in miniature; several of those mean the fund's remaining names contribute little to its movement.

Then the fund's own record against the combination: volatility, deepest drawdown and risk-adjusted return for the fund and for an equal-weighted blend of the named holdings, so the user sees whether the fund smoothed anything. Compute the blend through portfolio_risk when the weights are equal, and say the weights were chosen rather than taken from the fund.

## What the answer should say, and what it should not

The useful conclusion is about what the fund adds: breadth the user would not assemble alone, rebalancing it does for them, a cost lower than buying the names, or a movement so close to its largest holdings that the breadth is nominal. State it as an inference from the correlations and the weight of the named holdings in the fund's name, not as a computed concentration.

Do not claim a fund is diversified because it holds many names, and do not claim it is concentrated because a few names are large, without the comparison behind it. When the named holdings already explain most of the fund's movement, say so and say what that implies for someone choosing between the two. When they explain little, the fund is doing work the user would otherwise have to.

A fund that tracks an index tightly and a blend of its largest names can still differ through rebalancing and equal weighting. Say which difference the figures show rather than attributing it to the fund's design.
