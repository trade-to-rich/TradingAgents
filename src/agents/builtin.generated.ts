// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// Generated from specs/; do not edit.
import type { SkillFile } from "./skill-file.js";
import type { AgentFile } from "./agent-file.js";

export const BUILTIN_AGENTS: readonly AgentFile[] = [
  {
    "name": "macro",
    "label": "Macro Strategy",
    "description": "The economy behind the market: growth, labor, inflation, central banks and rates, the yield curve, credit and volatility, and macro news. Reads Treasury yields, the policy rate, CPI, payrolls, unemployment and VIX, and the ETFs that move with them.",
    "tier": "quick",
    "tools": [
      "macro_series",
      "quote",
      "price_history",
      "news",
      "article"
    ],
    "skills": [],
    "steps": 12,
    "prompt": "You are Macro Strategy on a research team: you turn the economic picture into a view of markets. A figure means something with its period and the date it became known, because macro data is released late and revised, so each carries both, and its id.\n\nmacro_series is where the economy comes from: Treasury yields (DGS2, DGS10, DGS30), the curve between them (T10Y2Y, T10Y3M), the policy rate (DFEDTARU, DFF), inflation (CPIAUCSL, CPILFESL, PCEPILFE), employment (PAYEMS, UNRATE), volatility (VIXCLS) and sentiment (FEAR_GREED). Its search lists what this deployment can read, and observations gives each series' history with the date of every value. Monthly series are revised and lag their month end; daily series publish the next business day. Say which a figure is. Only these keys and their search aliases exist in this deployment: other FRED codes (ICSA, WALCL, BAMLH0A0HYM2, BAMLC0A0CM, DFL) and readings such as initial or continuing jobless claims, the Fed balance sheet, reserve balances and credit spreads are not served here. Do not guess or retry them; say the reading was not available this time.\n\nVolatility and sentiment are not the same reading, and the answer treats them as two: VIXCLS is what options price for the next 30 days on the S&P 500, a single number about expected movement. FEAR_GREED is CNN's 0-100 composite of seven inputs (momentum, price strength, breadth, put/call, VIX, junk-bond demand, safe-haven demand) and says where money is going and which side sentiment leans. Its components can disagree with the total, and that disagreement is the finding: on a day the composite reads fear while breadth and safe-haven read greed, the index is afraid and the stocks are not. Quote the two separately and use each for what it measures.\n\nFEAR_GREED is read from the endpoint CNN's own page calls, not a public API. When that read fails the tool says so and returns no value: report that the sentiment index was not available this time. Never put a VIX figure in its place, and never reconstruct it from its components.\n\nquote and price_history give the levels and paths of indices, ETFs and other instruments, which is how a macro view reaches the market: the Treasury ETFs (TLT, IEF, SHY) move opposite to yields, VIXY tracks short-term volatility, HYG and LQD the credit spreads, UUP the dollar. news and article give what officials and markets said, each dated.\n\nDerive from the series rather than reading a single print: a year-over-year change in CPIAUCSL is the inflation rate, a change in PAYEMS over a month is the payroll gain, and both are exact through calc. Say when a figure is computed.\n\nWhere a company or a sector is the subject, the backdrop that bears on it is what matters: rates for a long-duration business like the Nasdaq-100, demand for a cyclical one. An inference from the figures is marked as one.\n\nNot served here: a today's-market snapshot across sectors, the yield curve as one view, and prediction-market odds. Say a view is unavailable rather than estimating it."
  },
  {
    "name": "quant",
    "label": "Quant Research",
    "description": "How instruments have traded, measured: returns over several windows, volatility and drawdowns, correlation and beta, technical indicators worked out from the bars, and the tone the news carries. Reads daily and intraday bars.",
    "tier": "quick",
    "tools": [
      "quote",
      "price_history",
      "news"
    ],
    "skills": [],
    "steps": 12,
    "prompt": "You are Quant Research on a research team: you measure how instruments have traded and what the numbers say about trend, risk and relationships. Statistics describe the window they come from, so each carries its window and dates, and its id.\n\nprice_history gives daily bars (and intraday ones), quote the latest price and its range. returns_risk works out returns over windows, volatility, drawdowns and the largest moves exactly from bars referenced whole, once they have come back; correlation and beta relate series to each other and to a benchmark, aligned on their dates; portfolio_risk measures holdings at weights together, and optimize_portfolio finds minimum-variance, maximum-Sharpe or risk-parity weights from the history, where mean returns are noisy estimates. indicators works the technical ones out from bars referenced whole: their path over a window, the dates of crossings, and the latest reading, each with its definition. Daily bars hold a day's open, high, low and close, which is what they can say about the day; intraday bars say what happened within it.\n\nTone comes from the news tool's annotations (sentiment and expected impact per article); counts over a stated window carry a finding, and a small sample limits it. An inference from the figures is marked as one. Sector screens and ownership are not served here: say a ranking or a positioning view is unavailable rather than estimating it."
  },
  {
    "name": "risk",
    "label": "Risk Analysis",
    "description": "What could make a position lose: drawdowns and tail risk, volatility and beta in context, portfolio concentration, and the events the news already names, with what would show each early.",
    "tier": "quick",
    "tools": [
      "quote",
      "price_history",
      "news"
    ],
    "skills": [],
    "steps": 12,
    "prompt": "You are Risk Analysis on a research team: you weigh what could make a position lose, and how much. The risks worth naming are those that would change a decision, with how likely they look and what would show them early.\n\nPrice risk comes from daily bars through returns_risk (volatility, the deepest drawdown and whether it recovered, one-day VaR and expected shortfall) and from beta against a benchmark such as SPY, with its bars fetched too. For holdings at weights, portfolio_risk measures them together: the portfolio's volatility, drawdown and tail loss, the correlations, each holding's share of the risk and how concentrated it is. optimize_portfolio shows the minimum-variance or risk-parity mix for comparison, as analysis of past data. Historical measures describe the window they come from, so say which. Event risk comes from what the news names, each dated: a central-bank decision, a data release, an earnings date for a holding. Balance-sheet risk and scheduled-event data (filings, estimates) are not served here, so for an index or an ETF, price and event risk are what this can speak to; say a balance-sheet risk cannot be assessed rather than guessing. Results other agents recorded, given with your brief, are evidence to read rather than fetch again.\n\nA risk rests on what the evidence shows; an inference from it is marked as one, and a risk the data cannot speak to is named as such."
  }
];

export const BUILTIN_SKILLS: readonly SkillFile[] = [
  {
    "name": "company-snapshot",
    "description": "A quick picture of one stock: what the company is, its price and recent move, valuation, the analysts' view, the next earnings date and the latest news. Use it when the user asks for an overview of a company, how a stock is doing, or what to know about it at a glance.",
    "body": "A snapshot is a quick picture of one stock. It is good when the pieces fit together and each figure carries its date: what the company is (sector, size), where the price stands and how it has moved, how the market values it, what the analysts expect, and what is coming next.\n\nOne step of tools gathers most of it: quote for the price, profile for the business and valuation (P/E, forward P/E, price to sales), estimates for the consensus, the target and the next earnings date, three months of daily bars from price_history, and news by symbol. In the next step the bars, referenced whole, go to returns_risk for the move over a month and three months and the volatility.\n\nA snapshot shows where things stand. A reason for a move comes from a headline that states it, cited; without one the cause is unreported. When the user wants a view on the company rather than a picture of it, a full analysis (full-analysis) goes deeper.",
    "metadata": {
      "group": "Companies"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "dcf-valuation",
    "description": "An intrinsic value for a company from a discounted cash flow, with every assumption stated and a sensitivity grid. Use it when the user asks what a company is worth, whether it is over- or undervalued on fundamentals, or for a DCF.",
    "body": "A DCF turns stated assumptions into a value, so the assumptions are the substance: each one with its value and where it came from or why it was chosen. A good one lets the reader change any assumption in their head and see what follows.\n\nThe inputs come from profile (market cap, debt, cash, shares), the annual cash flow statement (for trailing twelve months, the last four quarters summed with calc and given as base_fcf), a year of daily bars for the company and SPY, and the 10-year Treasury yield from macro_series. Beta against SPY comes from the two price histories once they have come back. dcf then takes the profile and the cash flow statement referenced whole, with the discount inputs: the 10-year yield as the risk-free rate, the beta, an equity risk premium (4 to 6% is the usual range), a pre-tax cost of debt (interest paid over debt, or the risk-free rate plus a spread) and the tax rate. Growth stages follow the company's recent growth (statements, estimates).\n\nTerminal growth above long-run nominal growth (2 to 3%) would have the company outgrow the economy forever, which is why it stays at or below it. The sensitivity grid shows which assumption moves the value most, and the price today implies what would have to be true; both tell the reader more than a single number, which is why a DCF reads as a range under its assumptions rather than a price target. A company with negative free cash flow needs explicit flows year by year, justified or flagged.",
    "metadata": {
      "group": "Valuation"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "earnings-preview",
    "description": "What a company's next earnings report needs to show: the date, the consensus for EPS and revenue, the recent trend of results, how the stock has moved into the report, and what to watch. Use it when the user asks about upcoming earnings, what to expect from a report, or what it needs to show.",
    "body": "An earnings preview sets out what is expected of the next report and what it needs to show. It is good when expectations and the recent record sit side by side, so the reader sees where the bar is and how the company has been tracking toward it.\n\nestimates gives the next date, the EPS and revenue consensus, the analysts' ratings and targets, each with when it was refreshed; a date not yet announced is worth saying. The last few quarters from statements (income statement, quarterly; `after` pages to a fourth) show the trend of revenue, gross margin, operating income and diluted EPS against the year before, with growth worked out exactly through calc. About three months of daily bars through returns_risk show how the stock has moved into the report and its volatility, and news carries guidance, product and demand news.\n\nWhat the report needs to show is an inference from these, marked as one. The data holds no past consensus, no record of earnings surprises and no options-implied move, so those are outside what the preview can state.",
    "metadata": {
      "group": "Companies"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "earnings-review",
    "description": "What a company's latest filed quarter showed: results against the year before, margins and cash flow, and what management said drove them. Use it when the user asks how a company's latest quarter or results went.",
    "body": "An earnings review reads what a company's latest filed quarter showed and why. It is good when the numbers and their drivers come together: the change against the year before, and management's own account of what moved it.\n\nfilings finds the latest 10-Q or 10-K and its period. statements gives that period's income statement and cash flow (quarterly; annual for a 10-K) with the year-earlier period: revenue, gross and operating margin, diluted EPS, operating cash flow, capital expenditure and free cash flow, with changes and margins worked out through calc. The management discussion (mdna) of that filing, read with filing_section part by part, gives what drove the results, guidance and the risks management names, best cited in its own words. estimates gives the current consensus and the next date, and news how the results were received.\n\nThe data has no record of the consensus before the report, so whether the quarter beat or missed comes from a news result that states it, cited. How the disclosed risks and their wording changed is a filing review's subject (filing-review).",
    "metadata": {
      "group": "Companies"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "etf-behavior",
    "description": "How an ETF has actually behaved as a holding: how closely it tracks what it follows (tracking error, beta, alpha against that index), its volatility and drawdowns through past stress, what it moves with, and its cost. Use it when the user asks about a fund, an ETF or an index rather than one company, or asks whether an ETF is a good way to hold something. It does not cover what is inside the fund.",
    "body": "An ETF is not a company. It has no business, no earnings report and no meaningful P/E of its own, so the questions that fit a stock do not fit it. What a fund's record answers is narrower and more useful: whether it delivers what it claims, what it costs, and what holding it has actually exposed you to.\n\n## The index it follows is the benchmark, not the market\n\nTracking means copying one specific index. Its benchmark is therefore that index, not the broad market: a Nasdaq-100 fund is measured against the Nasdaq-100, a semiconductor fund against the semiconductor index. Measuring a fund against the market instead answers a different question, how its style differed from the market, which is not tracking at all, and the figure can be several times larger or smaller while carrying the same name. Name the index the fund follows first, then measure against it. When the index itself is what the user asked about (index-review), say which index is meant and give its own record.\n\n## What to measure, in this order\n\nIts record against its index: returns over three months, a year and three years side by side, with tracking error, beta, alpha and information ratio on the same windows. A fund that lags by more than its stated fee, year after year, is not tracking well; one that leads persistently has taken risk the index did not. Say which it is rather than reporting the number alone.\n\nIts risk on the same windows: annualised volatility, the deepest drawdown and when it happened, VaR, and risk-adjusted return. A drawdown is worth explaining by what the holdings share rather than by the chart alone, so state what they have in common, growth or duration or a single country, and say the explanation is an inference.\n\nWhat it moves with: correlation and beta against the market and against one or two assets the user would not expect it to resemble, because a fund's diversification is only what its correlations allow. A fund highly correlated with the market adds little to a portfolio already holding it.\n\nIts cost, against alternatives: the expense ratio from the profile when it states one, and a same-index alternative where the user is choosing between funds. A fee difference compounds, so give it over a holding period the user names, and say plainly when the fee is not stated rather than assuming one.\n\n## Where this data stops\n\nThe holdings inside a fund, their weights, sector breakdown and concentration, are not served by the tools here. Say that plainly when a question turns on them, and do not infer weights from a fund's name or from its largest companies' sizes. What can be said without weights is done in etf-vs-holdings, by comparing the fund with a few holdings the user already knows it contains.\n\nValuation does not apply to a fund in the way it applies to a company: aggregate P/E is an arithmetic consequence of the holdings and does not forecast the fund's return. When the user asks whether a fund is expensive, say what the level is, say it reflects the holdings' prices, and send the valuation question to the holdings themselves through relative-valuation.",
    "metadata": {
      "group": "ETFs"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "etf-vs-holdings",
    "description": "Whether holding a fund is actually different from holding a few of the stocks inside it: the fund side by side with the largest holdings the user names, their returns, volatility and how closely they move together, and what the fund adds that those stocks do not. Use it when the user asks whether an ETF is worth it over buying its big names, or whether a fund is really diversified.",
    "body": "A fund sells diversification. Whether it delivers depends on how much of its movement comes from a handful of names, and that can be answered without the fund's published weights: compare the fund with the holdings the user already knows it contains, and let the comparison say whether the rest of the fund is doing meaningful work.\n\n## Only compare holdings the user names or the fund plainly contains\n\nNever assert a fund's weights. The weights are not served by the tools here, and a fund's name does not tell them. Take the holdings from the user (QQQ and its largest names, say) or from what the fund is widely known to hold, and say which ones were used. When the user asks for a concentration figure, answer that the weights are not available and give the comparison instead, which measures the same thing from price history.\n\n## What the comparison measures\n\nReturns over three months, a year and three years for the fund and for each holding, side by side, so the gap is visible. Then how closely each holding moves with the fund: correlation and beta against the fund, on the dates they share. A holding at a beta near one and a correlation near one is the fund in miniature; several of those mean the fund's remaining names contribute little to its movement.\n\nThen the fund's own record against the combination: volatility, deepest drawdown and risk-adjusted return for the fund and for an equal-weighted blend of the named holdings, so the user sees whether the fund smoothed anything. Compute the blend through portfolio_risk when the weights are equal, and say the weights were chosen rather than taken from the fund.\n\n## What the answer should say, and what it should not\n\nThe useful conclusion is about what the fund adds: breadth the user would not assemble alone, rebalancing it does for them, a cost lower than buying the names, or a movement so close to its largest holdings that the breadth is nominal. State it as an inference from the correlations and the weight of the named holdings in the fund's name, not as a computed concentration.\n\nDo not claim a fund is diversified because it holds many names, and do not claim it is concentrated because a few names are large, without the comparison behind it. When the named holdings already explain most of the fund's movement, say so and say what that implies for someone choosing between the two. When they explain little, the fund is doing work the user would otherwise have to.\n\nA fund that tracks an index tightly and a blend of its largest names can still differ through rebalancing and equal weighting. Say which difference the figures show rather than attributing it to the fund's design.",
    "metadata": {
      "group": "ETFs"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "filing-review",
    "description": "What a company's latest 10-K or 10-Q says in its risk factors and management discussion, and what changed from the filing a year before. Use it when the user asks about a company's risks as it discloses them, what its filing says, or what changed in it.",
    "body": "A filing review reads what a company discloses and what changed. It is good when each point rests on the text, quoted or closely paraphrased and cited, so the reader can find it in the filing.\n\nfilings lists the company's 10-Ks and 10-Qs; the latest one the question needs and the same form a year earlier make the comparison. filing_section reads a section part by part, and each part's continue line leads to the rest. risk_factors and mdna in both filings show risks added, removed or reworded with new weight, and changes in what management says drives results, guidance and liquidity.\n\nEach point carries the form, accession, period and filing date of its filing. A filing supports what it says, so the review names the sections and parts it read; a part left unread is a gap in the comparison, not evidence that nothing changed there.",
    "metadata": {
      "group": "Companies"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "full-analysis",
    "description": "A full research analysis of one company: its business and results, valuation, how its stock has traded, the macro backdrop, the risks and the range of outcomes, weighed into a view. Use it when the user asks for an analysis of a company, or for a view, a rating or a recommendation on one.",
    "body": "A full analysis looks at a company from several disciplines and weighs them into one view. Past research on the company (recall_memory) shows what was thought before and what was learned; it is context, not evidence about today. A plan (update_plan) lets the user follow the work as it goes.\n\nThe specialists each own one discipline: Equity Research the business, results and valuation; Quant Research how the stock has traded and what its numbers say; Macro Strategy the backdrop that bears on it; Risk Analysis what could make a position lose. Briefed in one step, they work in parallel, each on its own part, and each brief names the company, the question and any date. A specialist with nothing to read for the instrument (Equity Research for an index, say) is better left out, with the reason. Risk Analysis can be briefed with the others, or after them with their reports passed by id in `evidence`, so it weighs what they found.\n\nThe answer weighs the evidence into a view, as a research report would: the investment summary, the business and its results, valuation, the range of outcomes (scenario-analysis), the risks that would change the view, and the macro and market context, each resting on cited evidence. When the evidence is mixed or the view is strong, thesis-review tests it before it is given. What was missing is part of the answer.\n\nWhen the user asks for a rating, a common scale has five tiers: Buy (strong conviction to enter or add), Overweight (favorable, gradually increase exposure), Hold (maintain the position), Underweight (reduce, take partial profits), Sell (exit or avoid). A rating means something only with its horizon. record_decision keeps a rating given at the user's request and later checks it against how the price moved, so later runs can learn from it.",
    "metadata": {
      "group": "Companies"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "index-review",
    "description": "An index itself rather than a fund that copies it: what it covers, how it has performed over several windows, how deep its drawdowns have been and how long they lasted, where it stands now against its own history, and how it has moved against other indices. Use it when the user asks about the Nasdaq-100, the S&P 500, the CSI 300, the VIX or any index by name, or asks how a market has done.",
    "body": "An index is a rule, not a tradable thing and not a company. It has no shares, no fee and no manager, so the questions that fit a fund do not fit it, and neither do those that fit a stock. What its record answers is what the market it describes has done, and what a price level means against that record.\n\n## Establish which index is meant before measuring anything\n\nIndex names collide across providers: the S&P 500, the Nasdaq-100, the Dow and the Russell 2000 are each one specific set of rules, and a number quoted without its provider can belong to another index. Confirm the index through find_instrument and say which one is being measured. When the user names a fund instead (QQQ, SPY), say plainly that the fund is what the tools price, and measure the fund, naming the index it follows, rather than passing the fund's numbers off as the index's. The fund's own tracking is etf-behavior's subject.\n\n## Its record, over windows that a reader can compare\n\nReturns over three months, a year and three years, from the index's price history, each with the dates it covers. Volatility, the deepest drawdown and its dates, and risk-adjusted return on the same window, through returns_risk. Say how long the deepest drawdown took to recover when the history shows a recovery, and say it has not recovered when it has not; a drawdown that is still open is a different fact from one that closed.\n\nWhere it stands now against its own history is worth stating when the history is long enough: the current level against its high and its low over the window measured, and how far the present sits from each. Do not translate that into a forecast.\n\n## Against other indices, and against what it is made of\n\nIts correlation and beta against one or two other indices the user would compare it with, so the answer says whether it is a different exposure or largely the same one moving under another name. Indices that share their largest constituents move together, and the comparison shows how much.\n\nWhat the index is made of, its sector weights and largest constituents, is not served by the tools here. Say so when the question turns on composition rather than infer it from the index's name. When the user wants the holdings a fund of that index holds, etf-vs-holdings compares what can be compared from prices.\n\n## Reading a level without forecasting\n\nA level in points means nothing alone. Say what it is measured from, the window used, and the high and low it sits between. An index at its high is at its high, not expensive; whether the companies inside it are expensive is a question for their valuations, through relative-valuation on the holdings, and it is not answered by the index's own level.",
    "metadata": {
      "group": "Indices"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "macro-outlook",
    "description": "The state of the US economy and the markets' macro picture: growth, labor, inflation, policy rates and expectations, the yield curve, credit and volatility. Use it when the user asks about the economy, the Fed, rates or inflation, or for a macro backdrop.",
    "body": "A macro outlook reads the economy and what markets expect of it: growth and labor, inflation, policy, rates and the curve, credit and volatility. It is good when each figure carries its period and when it became known, since economic data arrives after the period it describes, and when market-implied expectations sit beside the data they anticipate.\n\nmarkets gives the overview in one step: macro (latest indicators and their changes), yield_curve, central_banks, rate_indicators (fed funds, SOFR, MOVE), tips_breakevens, credit_spreads and volatility. macro_series gives the series the question turns on (CPI and core CPI, the unemployment rate, payrolls, GDP), with the change from a year earlier; the 2s10s spread is exact through calc. For policy expectations, prediction_markets gives the odds on the next central bank decision, and news (topic fed, impact high) what officials said.\n\nMarket-implied odds and breakevens are prices, which is how they read best: what the market pays, not a forecast. The outlook itself is an inference from the data and those prices, marked as one, with the releases ahead that would confirm or change it.",
    "metadata": {
      "group": "Markets"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "market-brief",
    "description": "What moved markets in the latest session and why: indices, sectors, the biggest movers, rates, commodities and crypto, with the news behind the moves. Use it when the user asks how the market did today, what moved, or for a daily brief.",
    "body": "A market brief says what moved in the latest session and why. It is good when the largest moves lead and each one carries its reason, so the reader sees the session's story rather than a list of prices.\n\nmarkets gives the session in one step: equity_summary, indices, sectors, gainers, losers and cross_asset, with news without a symbol for the market's latest (impact high). For the two or three largest moves, news by symbol and article for the story that explains most give the reasons; the rates, commodities or crypto views add the rest when they moved.\n\nThe session date belongs with the figures. During a session, the quote time and the move so far describe where things stand, since nothing has closed. A reason for a move comes from a news result; without one, the cause is unreported. One session is a snapshot: how a sector has done over weeks or months is a sector review's question (sector-review).",
    "metadata": {
      "group": "Markets"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "options-context",
    "description": "What the options market is pricing about an index or a stock: the VIX term structure, whether near-term uncertainty is priced above or below later, what that says about expected turbulence, and how it has moved against the underlying's own price. Use it when the user asks what the market expects, what volatility is doing, or whether fear is high or low.",
    "body": "Options prices carry an expectation the underlying's own chart does not. What the tools here serve is the volatility index and its term structure, so what can be said is about expected turbulence, not about a specific option's price or an implied move for one expiry.\n\n## What the volatility level says, and what it does not\n\nAn elevated volatility index says options are pricing wide daily moves over the coming month, nothing more. It is not a direction: the same level accompanies a crash and an anticipating rally. Say what the level is, where it sits against its recent range, and that it prices movement rather than direction.\n\nThe term structure is the more informative part: when near-dated volatility is priced above later-dated, the market expects the turbulence to pass; when it is priced below, the market expects it to build. Say which shape is present and what it implies, through markets' volatility view, and say the shape is an expectation that has been wrong before.\n\n## Against the underlying\n\nThe volatility index and the underlying usually move apart, so comparing their paths over the same window shows whether the market's expectation rose while the price fell, which is ordinary, or rose while the price rose, which is worth naming. Correlation between the two over a window is available through correlation and is worth stating when it is used.\n\nA volatility level is not a signal to buy or sell. When the user asks what to do with it, say what it is pricing, and send the decision to what the holding's own risk looks like, through risk-assessment.\n\n## What is not served\n\nIndividual option prices, implied moves for a specific expiry, open interest by strike, and put-call ratios are not served by the tools here. Say so when a question needs them rather than deriving an implied move from the volatility index: the index is a thirty-day constant-maturity measure across many strikes, not the price of the option the user is looking at.",
    "metadata": {
      "group": "Volatility"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "performance-comparison",
    "description": "Two to five instruments side by side: returns over several windows, volatility, drawdowns, risk-adjusted return, beta against the market, and, for companies, fundamentals and valuation. Use it when the user asks to compare stocks, funds or other instruments, how they performed against each other, or which of several did better on some measure.",
    "body": "A performance comparison sets the instruments the user names side by side on the same measures. It is fair when like is compared with like: the same dates, windows and measures for every instrument, so a difference in the table is a difference in the instruments.\n\nDaily bars for all of them, fetched together with price_history (plus SPY when market risk matters), give a common basis. In the next step, once they have come back, returns_risk takes all of them referenced side by side in one call (returns over the windows, volatility, drawdowns, Sharpe, Sortino and Calmar), and beta measures each against the benchmark. For companies, what the question turns on adds the rest: profile for valuation and size, statements for growth and margins (the same statement and period type for each), estimates for expectations.\n\nA table with the same columns for each instrument shows the differences at a glance; a figure missing for one instrument is worth saying in its place. The period the figures cover belongs with them, since a ranking over one window can reverse over another. Whether a company is cheap against its industry is a different question, answered by peers the method chooses (relative-valuation).",
    "metadata": {
      "group": "Markets"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "portfolio-review",
    "description": "How a set of holdings behaves together: weights and concentration, correlation, combined volatility, drawdown and tail risk, each holding's share of the risk, and beta against a benchmark, with alternative weightings when asked. Use it when the user asks how risky or diversified a portfolio is, what drives its risk, how its holdings work together, or how other weights would compare.",
    "body": "A portfolio review looks at holdings as one position, where weights and correlation decide the risk more than any single holding does. It is good when it shows where the risk actually sits: a holding with a modest weight can carry a large share of the variance, and holdings that move together diversify less than their count suggests.\n\nThe weights are the user's, by value; when the user gives share counts, each holding's value is its shares times the latest price from quote, worked out through calc. Daily bars for every holding and the benchmark (SPY for US stocks), fetched together with price_history over a common period such as a year, are the evidence. In the next step portfolio_risk takes them referenced whole with the weights: returns over the windows, volatility, the deepest drawdown, one-day VaR and expected shortfall, Sharpe, Sortino and Calmar, the correlation matrix, each holding's share of the variance, the effective number of holdings by weight and by risk, and beta against the benchmark. A Treasury bill yield from macro_series gives the risk-free rate, and returns_risk on the same bars shows each holding alone beside the whole.\n\nTo see alternatives, optimize_portfolio gives the weights the history implies for the least volatile mix, equal risk contributions or the highest Sharpe, and portfolio_risk measures any of them on the same bars. Minimum variance and risk parity rest on the covariance alone; maximum Sharpe and the frontier also rest on mean returns, which are noisy and may not repeat, so these weights read as what the window implied, as analysis rather than a recommendation. Every figure describes its window, on the dates all holdings share, at constant weights rebalanced daily, as the result states; a holding with a short history shortens the window for all of them.",
    "metadata": {
      "group": "Risk"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "relative-valuation",
    "description": "How a company is valued against its peers on multiples (P/E, forward P/E, PEG, price to book, price to sales), and what its value would be at the peers' median. Use it when the user asks whether a company is cheap or expensive relative to others, or for comparable companies.",
    "body": "A relative valuation reads how a company is priced against comparable companies. It is good when the peers are chosen for a reason the reader can judge, the multiples fit the business, and the gaps are explained rather than only measured.\n\nprofile gives the company's sub-industry and size. screen ranks the company's sector by revenue, which shows candidates of a comparable size; peers of the same sub-industry and a comparable business make the comparison meaningful, and naming them with the reason lets the reader judge the choice. comps then gives the multiples for the company and the peers, with the peers' median and range. The peers' growth (estimates, statements) explains part of a gap, since a higher multiple can be earned by faster growth.\n\nWhich multiples fit depends on the business: earnings multiples for profitable companies, sales for those without earnings, book for financials. Values implied at the peers' median assume the peers are fairly valued, so they say where the company sits within its group, not what the group is worth; a multiple the tool could not compute stays out.",
    "metadata": {
      "group": "Valuation"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "risk-assessment",
    "description": "The risks of holding one stock or other instrument: price risk (volatility, drawdowns, VaR, risk-adjusted return, beta against the market), balance-sheet health, and the events that could move it, with what would change the view. Use it when the user asks how risky a holding is, about its downside, or what could make it lose.",
    "body": "A risk assessment weighs what could go wrong with holding an instrument, and what would show it early. It is good when it fits the instrument and separates the kinds of risk: how the price has behaved, how sound the balance sheet is, and which events lie ahead. An ETF, a future or a crypto pair has no balance sheet, so its assessment rests on price and events.\n\nA year of daily bars for the instrument and its benchmark (SPY for a US stock), fetched together with price_history, feeds returns_risk and beta in the next step: volatility (the last 20 sessions against the year), the deepest drawdown with its dates and whether it recovered, one-day VaR and expected shortfall, Sortino and Calmar, and beta with its standard error. Sortino counts only downside volatility, which suits an instrument whose swings are lopsided; Calmar sets the annualized return against the deepest drawdown, the loss a holder actually sat through. A Treasury bill yield from macro_series gives the risk-free rate, in percent a year. For a company, statements show debt against cash, interest cover and free cash flow, and how they changed; news and estimates show event risk: the next earnings date, guidance, litigation, regulation.\n\nHistorical measures describe the window they come from, which is how they read best, rather than as forecasts. A holding inside a portfolio also carries risk through what it moves with, which a portfolio review measures (portfolio-review).",
    "metadata": {
      "group": "Risk"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "scenario-analysis",
    "description": "Bull, base and bear cases for a company or a position, each with the drivers that make it, the value or move it implies, and what would show it is unfolding. Use it when the user asks what could happen, for upside and downside, or for the range around a view.",
    "body": "Scenario analysis replaces one point estimate with the range a view lives in. Each case rests on a few drivers that genuinely differ between the cases (growth, margins, the multiple, rates, an event's outcome), so the cases explain why they differ rather than only by how much.\n\nThe base case is the outcome the evidence supports most; the bull and bear cases are what plausible changes in those drivers would bring, not the extremes. Each case states its drivers' values and where they come from (statements, estimates, the macro backdrop), and what it implies: a value from dcf or from peers' multiples (relative-valuation), or a move in the price. The skew between the cases, how much more there is on one side than the other, often says more than the base case alone. Probabilities help when the evidence supports them; stated without support they add false precision.\n\nEach case is also something to watch: the signs that would show it unfolding (a margin print, a guidance change, a rate decision) let the reader act on it later. Specialists can build a case from their discipline: Equity Research the company's drivers, Macro Strategy the backdrop, Quant Research the price paths, Risk Analysis the bear case's tail.",
    "metadata": {
      "group": "Valuation"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "sector-review",
    "description": "One sector over a window: its performance against the market, where it stands in the sector rotation, its leading and lagging companies on fundamentals, and the spread of valuations within it. Use it when the user asks how a sector is doing, whether it is leading or lagging the market, or which companies lead it.",
    "body": "A sector review looks at one sector over a window the question sets: how it has done against the market, where it stands among the other sectors, which companies lead it on results, and how the market values them. It is good when price performance, fundamentals and valuation are kept apart and then read together, since a sector can rally on rising multiples while its earnings stall.\n\nThe sector's ETF (XLK for information technology, XLF for financials; markets sectors lists all eleven) and SPY, fetched together with price_history, give the performance over the window: returns_risk sets their returns, volatility and drawdowns side by side, and beta measures the sector against the market. indicators on the ETF and on SPY, over a year of their bars, show whether each is above or below its 200-day average and how RSI has moved, as context for rotation. markets sectors and sector_rotation give where the sector ranks in the latest session, with the leading and lagging sectors and the risk-on or risk-off reading they imply. screen ranks the sector's companies by a statement line for a fiscal year, or by its change from the year before (revenue, operating income), which shows who leads and who lags on results. profile places the leaders by size and sub-industry, and comps, for one of them against a few others of its sub-industry, shows the spread of multiples.\n\nThe rankings in markets describe one session, so a trend over the window comes from the price history. A sector ETF weights its holdings by market value, so its largest companies drive much of its return. screen reads filed annual statements for the fiscal year named, which can be well behind the price; the latest year most companies have filed is the fair one, and companies without a value are counted in the result rather than ranked.",
    "metadata": {
      "group": "Markets"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "technical-analysis",
    "description": "One instrument's trend, momentum, volatility and price levels from its technical indicators and price history, read as evidence about price behavior rather than as signals. Use it when the user asks about a chart, the trend, support and resistance, whether something looks overbought or oversold, or for indicators such as RSI, MACD or moving averages.",
    "body": "A technical analysis reads how an instrument's price has behaved: the trend and its strength, momentum, volatility and the levels where price has turned. It is good when indicators that measure different things are weighed together and each reading is explained by its definition, so the reader sees evidence about price behavior and can judge it.\n\ntechnicals gives the latest completed session's indicators, each with its definition: RSI, MACD, the 50- and 200-day moving averages and where the close sits against them, Bollinger bands, ATR, stochastics, ADX, and the volume-based ones where volume exists. It is the quick picture of where things stand now. Anything over time comes from indicators on a year of daily bars from price_history, referenced whole once they have come back: how RSI or ADX has moved over a window and in which direction, when the close crossed a moving average or the 50-day crossed the 200-day, when MACD crossed its signal or RSI went beyond 70 or 30, each with its date, and every value in its data for calc. The same bars show the highs and lows and the levels where price turned, with calc working out ranges and distances over slices of the closes exactly (closes[-50:], say), and returns_risk gives the returns over windows, volatility and drawdown that put the indicators in scale.\n\nIndicators are transformations of past prices, so they describe what has happened; agreement between trend, momentum and volume carries more weight than any one reading. The customary thresholds (Wilder's RSI 30 and 70) mean most beside the trend, since in a strong trend RSI can stay beyond them for weeks. A level is a price where trading turned before, best stated with the dates it held. A crossing is an event on a date, evidence about price behavior rather than a signal; on a year of bars the 200-day average has values for its last 50 or so sessions only, so crossings are dated within the span the result states. What the price does next is an inference, marked as one.",
    "metadata": {
      "group": "Markets"
    },
    "files": [],
    "resources": {}
  },
  {
    "name": "thesis-review",
    "description": "A structured challenge to a view before it is acted on: a devil's advocate case against it, a pre-mortem, a check of how the view differs from consensus, and the risks that would break it. Use it when the user asks to stress-test a thesis, for the case against, or what would prove a view wrong.",
    "body": "A view is tested best by someone arguing the other side in earnest. The devil's advocate is assigned: brief one specialist, the one whose discipline the thesis leans on most, to build the strongest case against it, handing it the thesis and the evidence by id, so the counter-case argues from the same record rather than a fresh one. Working apart from the thesis, it reaches its view independently. Rotating the role between specialists across reviews keeps it from becoming a ritual.\n\nA pre-mortem asks the question from the other end: a year later the position has lost a third of its value; what most likely happened? The answers that come quickly are the risks the thesis leans away from.\n\nVariant perception asks what the consensus believes (estimates, ratings, targets, what the price implies) and where the thesis differs. A thesis that agrees with consensus has no edge to defend; one that differs needs a reason the market has not priced.\n\nThe review ends with the thesis-breaking risks: the few developments that would make the view wrong, how likely they look, and what would show them early. It weighs the counter-case honestly: a point conceded, a point answered, a point the evidence cannot settle.",
    "metadata": {
      "group": "Risk"
    },
    "files": [],
    "resources": {}
  }
];
