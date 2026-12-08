# 系统里有什么：专家、工具、技能

> **这份文档回答什么**：这个系统到底有哪些可调用的东西，每个是干什么的，以及 skill 是怎么用起来的。
>
> **为什么值得单独写**：agent、tool、skill 这三样容易混。它们的区别不在名字，而在**谁在什么时候把它们读进上下文**。第 1 节先讲这个，后面才是清单。

---

## 1. 三者的区别（先讲清，否则清单看不懂）

| | 是什么 | 谁读它 | 什么时候读 |
| --- | --- | --- | --- |
| **工具（tool）** | 一个函数，吃参数返回数据 | 模型调用 | 每次调用时执行，结果回到对话里 |
| **专家（agent）** | 一个独立的子 agent，有自己的上下文和工具白名单 | 主 agent 派它 | `run_agent` 调用时，它开一个全新的上下文 |
| **技能（skill）** | 一套方法论，一段"这类问题该怎么做"的说明 | 主 agent 读进自己的上下文 | `use_skill` 调用时，正文塞进**当前**对话 |

一句话记忆：

```text
工具 = 我能查什么
专家 = 谁能替我去查（另一个上下文的我）
技能 = 这类活该怎么干（给我自己看的操作手册）
```

**关键差别在上下文**：派专家是开新上下文（贵，但隔离）；载技能是往当前上下文里加文字（便宜，但占窗口）。这就是为什么简单问题不该派专家，而该自己载技能。

---

## 2. 专家：三个

位置 `specs/agents/`，编译进 `src/agents/builtin.generated.ts`。

| 专家 | name | 管什么 | 可用工具 | 步数上限 |
| --- | --- | --- | --- | --- |
| **Macro Strategy** | `macro` | 经济图景翻译成市场观点：增长、就业、通胀、央行与利率、收益率曲线、信用、波动率、宏观新闻 | `macro_series`、`quote`、`price_history`、`news`、`article` | 12 |
| **Quant Research** | `quant` | 测度交易行为：多窗口收益、波动率与回撤、相关性与 beta、技术指标、新闻情绪 | `quote`、`price_history`、`news` | 12 |
| **Risk Analysis** | `risk` | 什么会让持仓亏钱：回撤与尾部风险、波动率与 beta、组合集中度、新闻已点名的事件 | `quote`、`price_history`、`news` | 12 |

### 为什么只有三个

README 里写着四个，第四个 **Equity Research**（公司财报、文件、估值、持股、新闻）在提交 `59269bd` 里被删了。那份提交的说明是"研究标的是 QQQ（纳斯达克 100 ETF），据此重排数据与分工"——既然主要看指数和宏观，个股研究的专家就用不上了。

**这是一处需要留意的漂移**：README 和 `learning/` 下几份文档还写着四个专家，但代码里只有三个。实际能被 `run_agent` 派出去的只有上表这三个。

### 它们怎么被派出去

主 agent 的系统提示里有这么一段（`src/engine/delegation.ts:131` 的 `agentList()`）：

```text
Your agents, research teams that each own a discipline and its tools (ask them with run_agent):
- macro: The economy behind the market: ...
- quant: How instruments have traded, measured: ...
- risk: What could make a position lose: ...
```

也就是**主 agent 只看到每个专家的一句话描述**，靠这句话决定派谁。派的时候要写一份 brief（目标、要回答什么、哪部分不属于它），因为子 agent 开工时是一张白纸。

每个专家默认用 12 步，可以在配置文件 `limits.agents.<name>.steps` 里覆盖。

---

## 3. 工具：约 32 个，分四类

数量按代码实数：**19 个数据工具 + 8 个计算工具 + 1 个证据工具 + 4 个控制工具 + 3 个记忆工具**。

### 3.1 数据工具（19 个）

这些"查数据"的工具，各自对应一个能力，由 `src/data/routes.ts` 决定去哪个数据源取。你 fork 里接的是长桥 + FRED 等免费源。

| 工具 | 查什么 |
| --- | --- |
| `quote` | 最多 20 个标的的最新报价（价格、当日涨跌、52 周区间、市值） |
| `price_history` | 一个标的的日线或分钟线（开高低收量），也支持期货、加密、价格序列 |
| `statements` | 一份财务报表（利润表/资产负债表/现金流），来自 SEC 申报 |
| `filings` | 一家美国上市公司的 SEC 文件列表（10-K、10-Q、8-K 等） |
| `filing_section` | 某份申报里某一段的正文（风险因素、管理层讨论等），分段读 |
| `news` | 新闻列表，可按标的、关键词、主题筛选 |
| `article` | 某一篇新闻的全文要点、事件、引用的数字和人 |
| `profile` | 公司简介与关键指标（行业、市值、估值倍数、利润率、增长、现金与债务） |
| `estimates` | 分析师预期：评级共识、目标价、评级分布、EPS 预测，以及财报日历 |
| `comps` | 一家公司对 3–8 个可比公司的估值倍数对比 |
| `ownership` | 谁在买卖：内部人交易（Form 4）、机构持仓 |
| `corporate_actions` | 拆股与现金分红（每股金额、除权日） |
| `technicals` | 最新一个已收盘交易日的技术指标（RSI、MACD、均线、布林带、ATR、随机指标、ADX） |
| `macro_series` | 宏观序列：最新几期，每个值带"什么时候可知" |
| `find_instrument` | 按名字或代码找标的，拿到后续工具要用的 key |
| `markets` | 今日市场视图：指数、板块、涨跌幅榜、成交活跃榜 |
| `screen` | 按某个报表科目给一个 GICS 板块内的公司排名 |
| `prediction_markets` | Polymarket 上的事件赔率（央行决议、选举、地缘、经济数据） |
| `tauric_view` | Tauric 自己的模型研究摘要——**是观点，不是数据** |

### 3.2 计算工具（8 个 + 1 个证据工具）

这些不联网，只算。输入可以是数字，也可以是对前面结果的引用（`{ref:"e7", path:"closes"}`）。

| 工具 | 算什么 |
| --- | --- |
| `calc` | 算术表达式：加减乘除乘方、括号、列表（`[a/b*100, c/d*100]` 逐项算）、索引切片 |
| `correlation` | 2–10 条序列的皮尔逊相关（默认用日收益率，也可用水平值） |
| `returns_risk` | 多窗口收益、年化波动率、最大回撤、单日 VaR、预期短缺、夏普/索提诺/卡玛 |
| `beta` | 每个资产对基准的 beta（带标准误）、相关性、R²、跟踪误差、多窗口超额 |
| `portfolio_risk` | 按权重持有的组合整体风险：组合波动率、回撤、尾部损失、相关性、各持仓的风险占比 |
| `optimize_portfolio` | 最小方差、最大夏普、风险平价三组权重，以及有效前沿 |
| `indicators` | 从完整 K 线算技术指标：某窗口内的走向、交叉日期、最新读数 |
| `dcf` | 现金流折现：增长阶段、永续增长、敏感性网格 |
| `evidence` | 按编号（`e7`）重新调出之前某条结果，可按路径取一部分（`closes[-1]`）。它是所有"引用前面结果"操作的底层 |

### 3.3 委派与流程控制（4 个）

| 工具 | 作用 |
| --- | --- |
| `run_agent` | 派一个专家去研究一份 brief，返回带引用的报告 |
| `use_skill` | 载入一个技能的方法说明（详见第 4 节） |
| `update_plan` | 给用户展示这次任务的步骤计划，并随进度更新 |
| `ask_user` | 向用户提问（最多三个，每个带选项），会结束本轮 |

### 3.4 记忆（3 个）

| 工具 | 作用 |
| --- | --- |
| `save_note` | 存一条关于用户的长期事实（持仓、偏好、约束） |
| `record_decision` | 记一条评级决策（标的 + 评级 + 期限 + 论点），等以后结算 |
| `recall_memory` | 回忆这个标的的历史决策、结果和教训 |

控制工具里的 `run_agent`、`use_skill`、`update_plan`、`ask_user` 四个，和记忆工具里的三个，只有在对应条件满足时才注入：没有可派专家时不给 `run_agent`，没有技能时不给 `use_skill`，headless 模式下不给 `ask_user`。所以实际一次对话看到的工具数会在 28–32 之间浮动。

---

## 4. 技能：16 个，这一节是重点

### 4.1 skill 到底是什么

一份 `SKILL.md`，front matter 加一段正文：

```markdown
---
name: dcf-valuation
description: An intrinsic value for a company from a discounted cash flow...
metadata:
  group: Valuation
---

A DCF turns stated assumptions into a value, so the assumptions are the
substance: each one with its value and where it came from or why it was
chosen...
```

注意它**没有 tools 字段**。技能不限制你能用什么工具，它只说"这类活该怎么一步步干"。

### 4.2 它是怎么被用起来的（三步，很容易搞错）

**第一步：所有 skill 的"名字 + 一句话描述"常驻在主 agent 的提示里。**

`delegation.ts:140` 的 `skillList()` 生成这样一段：

```text
Skills you can load with use_skill when a request calls for one:
- dcf-valuation: An intrinsic value for a company from a discounted cash flow...
- technical-analysis: One instrument's trend, momentum, volatility and price levels...
- ...
```

**只有描述，没有正文。** 16 个技能的名字和一句话都在，加起来大概两三千字符，这是"渐进披露"的设计：模型知道有哪些方法可用，但不需要提前读十六份操作手册。

**第二步：模型判断这次问题用得着哪个，调 `use_skill`。**

```json
{"name": "dcf-valuation"}
```

这时 `delegation.ts:436` 才把 `skill.body`（正文）塞进当前对话：

```
<skill_content name="dcf-valuation">
（正文全文）
</skill_content>
```

**第三步：正文进了上下文之后，模型照着它一步一步做**，用的还是原来的那些工具。

一次最多塞 10000 字符（`CALLS.textChars`），超了会分段，告诉它用 `from` 参数接着读。

### 4.3 一个容易误解的地方

**skill 不会给模型加新工具，也不会自动执行任何步骤。** 它就是一篇文章。

比如 `dcf-valuation` 会说"从 profile 拿市值债务现金股数，从年报现金流拿基期自由现金流，从 macro_series 拿十年国债收益率作无风险利率……"，但**具体调不调、按什么顺序调，仍然是模型自己决定**。技能的作用是把领域方法论显式写下来，减少它瞎试。

所以 skill 的价值不是"保证正确"，而是"降低跑偏概率 + 省掉摸索的 token"。

### 4.4 完整的 16 个技能

按 `metadata.group` 分四组：

**Companies（公司，5 个）**

| 技能 | 干什么 | 什么时候用 |
| --- | --- | --- |
| `company-snapshot` | 一家公司的速览：是什么公司、价格与近期走势、估值、分析师观点、下次财报日、最新新闻 | 问"这家公司怎么样""帮我快速看看" |
| `earnings-preview` | 下次财报该看什么：日期、EPS 和营收的共识、最近几季的结果趋势、股价进财报前怎么走、要留意什么 | 问"财报快出了要注意什么" |
| `earnings-review` | 最近一季财报讲了什么：同比结果、利润率与现金流、管理层说的驱动因素 | 问"上季度业绩怎么样" |
| `filing-review` | 最新 10-K 或 10-Q 的风险因素和管理层讨论，以及比去年同期的变化 | 问"公司自己披露了哪些风险" |
| `full-analysis` | 完整研究：业务与业绩、估值、股价走势、宏观背景、风险与结果区间，最后给一个综合观点 | 问"帮我全面分析一下这家公司" |

**Valuation（估值，3 个）**

| 技能 | 干什么 |
| --- | --- |
| `dcf-valuation` | 现金流折现给内在价值，每个假设写清来源，附敏感性网格 |
| `relative-valuation` | 对同业的倍数比较（PE、前瞻 PE、PEG、PB、PS），以及按同业中位数该值多少 |
| `scenario-analysis` | 乐观/中性/悲观三种情形，各自写清驱动因素、隐含价值或涨跌幅、什么信号说明正在发生 |

**Markets（市场，5 个）**

| 技能 | 干什么 |
| --- | --- |
| `macro-outlook` | 美国经济与宏观图景：增长、就业、通胀、政策利率与预期、收益率曲线、信用、波动率 |
| `market-brief` | 最近一个交易日什么在动、为什么动：指数、板块、涨跌最大者、利率、商品、加密，以及背后的新闻 |
| `performance-comparison` | 2–5 个标的横向比：多窗口收益、波动率、回撤、风险调整后收益、对市场 beta，公司还要比基本面与估值 |
| `sector-review` | 一个板块在某窗口内的表现：相对大盘、在板块轮动中的位置、领涨领跌的公司、板块内估值分布 |
| `technical-analysis` | 一个标的的趋势、动量、波动率和价格水平，用技术指标和价格历史读成"关于价格行为的证据"而非"买卖信号" |

**Risk（风险，3 个）**

| 技能 | 干什么 |
| --- | --- |
| `risk-assessment` | 持有一个标的的风险：价格风险（波动、回撤、VaR、风险调整收益、beta）、资产负债健康度、可能推动它的事件，以及什么会改变看法 |
| `portfolio-review` | 一组持仓放在一起的行为：权重与集中度、相关性、组合波动率与回撤与尾部风险、各持仓的风险占比、对基准 beta，需要时给替代权重方案 |
| `thesis-review` | 对已有观点做结构化挑战：反方论证、事前验尸（假设已经失败，倒推原因）、与市场共识的差异、会推翻它的风险 |

### 4.5 注意：技能的写法有一个统一要求

看 `technical-analysis` 的描述里那句：**"read as evidence about price behavior rather than as signals"**（读成关于价格行为的证据，而不是买卖信号）。

`thesis-review` 也是同样取向——它不是帮你确认观点，而是**专门提供反方论证**。

这不是随便写的。整套技能都在回避"给你一个结论"，而是给"证据 + 分歧 + 什么会推翻它"。这和前面专家提示词里那条"推断要标注"是同一条纪律的延伸。

---

## 5. 一张图理清调用关系

```text
用户提问
   │
   ▼
主 agent（有全部约 32 个工具 + 16 个技能的名字和描述）
   │
   ├─ 自己查数据 ──────────→ 数据工具（quote / price_history / ...）
   ├─ 自己算 ──────────────→ 计算工具（calc / returns_risk / ...）
   ├─ 载入方法 ────────────→ use_skill（正文进当前上下文）
   ├─ 派专家 ──┬───────────→ macro（只看得到 5 个工具）
   │           ├───────────→ quant（只看得到 3 个工具）
   │           └───────────→ risk （只看得到 3 个工具）
   └─ 记决策 ──────────────→ record_decision（等以后结算）
```

**注意专家的工具是白名单**：`macro` 只能看到那 5 个，`quant` 和 `risk` 只有 3 个。这是刻意的——工具越少，模型越不容易跑偏，也越省 token。

---

## 6. 三个常见误解

**误解一：skill 是一种特殊的工具。**
不是。工具是执行函数，skill 是一段文字。在 `use_skill` 的实现里（`delegation.ts:403`），它只返回 `{text}`，没有任何副作用。

**误解二：载入 skill 就会按步骤自动执行。**
不会。模型读了手册，仍要自己决定每一步调什么。手册的作用是减少摸索。

**误解三：专家越多越好。**
现在只有三个，而且 README 写的四个里删掉了一个。删的理由是研究标的变了——**专家是按实际需要配的，不是按能力清单堆的**。

---

## 7. 想改的时候改哪里

| 想做什么 | 改哪个文件 | 改完要做什么 |
| --- | --- | --- |
| 加/改专家 | `specs/agents/*.md` | 跑 `bun scripts/build-agents.ts` |
| 加/改技能 | `specs/skills/<name>/SKILL.md` | **注意：生成脚本不更新 skills**，见下 |
| 加工具 | `src/tools/` 下新建 + 在 `catalog.ts` 注册 | 无（直接编译） |

**技能那个坑要再说一遍**：`scripts/build-agents.ts` 第 81 行写着 skills 不在这个文件里，实际做法是把旧 `builtin.generated.ts` 里 `BUILTIN_SKILLS` 那段原样切回来。所以改 `specs/skills/` 之后跑脚本，**技能的改动不会生效**。要么手动改生成文件，要么另写一个生成器。
