---
name: index-review
description: An index itself rather than a fund that copies it: what it covers, how it has performed over several windows, how deep its drawdowns have been and how long they lasted, where it stands now against its own history, and how it has moved against other indices. Use it when the user asks about the Nasdaq-100, the S&P 500, the CSI 300, the VIX or any index by name, or asks how a market has done.
metadata:
  group: Indices
---

An index is a rule, not a tradable thing and not a company. It has no shares, no fee and no manager, so the questions that fit a fund do not fit it, and neither do those that fit a stock. What its record answers is what the market it describes has done, and what a price level means against that record.

## Establish which index is meant before measuring anything

Index names collide across providers: the S&P 500, the Nasdaq-100, the Dow and the Russell 2000 are each one specific set of rules, and a number quoted without its provider can belong to another index. Confirm the index through find_instrument and say which one is being measured. When the user names a fund instead (QQQ, SPY), say plainly that the fund is what the tools price, and measure the fund, naming the index it follows, rather than passing the fund's numbers off as the index's. The fund's own tracking is etf-behavior's subject.

## Its record, over windows that a reader can compare

Returns over three months, a year and three years, from the index's price history, each with the dates it covers. Volatility, the deepest drawdown and its dates, and risk-adjusted return on the same window, through returns_risk. Say how long the deepest drawdown took to recover when the history shows a recovery, and say it has not recovered when it has not; a drawdown that is still open is a different fact from one that closed.

Where it stands now against its own history is worth stating when the history is long enough: the current level against its high and its low over the window measured, and how far the present sits from each. Do not translate that into a forecast.

## Against other indices, and against what it is made of

Its correlation and beta against one or two other indices the user would compare it with, so the answer says whether it is a different exposure or largely the same one moving under another name. Indices that share their largest constituents move together, and the comparison shows how much.

What the index is made of, its sector weights and largest constituents, is not served by the tools here. Say so when the question turns on composition rather than infer it from the index's name. When the user wants the holdings a fund of that index holds, etf-vs-holdings compares what can be compared from prices.

## Reading a level without forecasting

A level in points means nothing alone. Say what it is measured from, the window used, and the high and low it sits between. An index at its high is at its high, not expensive; whether the companies inside it are expensive is a question for their valuations, through relative-valuation on the holdings, and it is not answered by the index's own level.
