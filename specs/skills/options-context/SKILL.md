---
name: options-context
description: What the options market is pricing about an index or a stock: the VIX term structure, whether near-term uncertainty is priced above or below later, what that says about expected turbulence, and how it has moved against the underlying's own price. Use it when the user asks what the market expects, what volatility is doing, or whether fear is high or low.
metadata:
  group: Volatility
---

Options prices carry an expectation the underlying's own chart does not. What the tools here serve is the volatility index and its term structure, so what can be said is about expected turbulence, not about a specific option's price or an implied move for one expiry.

## What the volatility level says, and what it does not

An elevated volatility index says options are pricing wide daily moves over the coming month, nothing more. It is not a direction: the same level accompanies a crash and an anticipating rally. Say what the level is, where it sits against its recent range, and that it prices movement rather than direction.

The term structure is the more informative part: when near-dated volatility is priced above later-dated, the market expects the turbulence to pass; when it is priced below, the market expects it to build. Say which shape is present and what it implies, through markets' volatility view, and say the shape is an expectation that has been wrong before.

## Against the underlying

The volatility index and the underlying usually move apart, so comparing their paths over the same window shows whether the market's expectation rose while the price fell, which is ordinary, or rose while the price rose, which is worth naming. Correlation between the two over a window is available through correlation and is worth stating when it is used.

A volatility level is not a signal to buy or sell. When the user asks what to do with it, say what it is pricing, and send the decision to what the holding's own risk looks like, through risk-assessment.

## What is not served

Individual option prices, implied moves for a specific expiry, open interest by strike, and put-call ratios are not served by the tools here. Say so when a question needs them rather than deriving an implied move from the volatility index: the index is a thirty-day constant-maturity measure across many strikes, not the price of the option the user is looking at.
