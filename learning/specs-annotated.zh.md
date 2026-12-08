# 专家提示词中文注解

> **这份文档解决什么**：`specs/agents/*.md` 和 `specs/skills/*/SKILL.md` 里的正文是英文提示词，会原样发给模型（`src/engine/delegation.ts:208`、`src/agents/catalog.ts:112`），所以不能随便翻译。但读不懂就没法学。
>
> **做法**：原文不动，逐段给中文注解。左列是原文，右列说的是**它约束了什么、为什么这么写**。
>
> **怎么读**：先看第 1 节的整体骨架，再按需查具体文件。跳过英文原文也能看懂。

---

## 1. 三个专家提示词用的是同一个骨架

不看具体内容，只看结构，`specs/agents/` 下三份文件都是这几块：

| 段落 | 承担什么 | 缺了会怎样 |
| --- | --- | --- |
| **开头一句** | 你是谁、你产出什么、你的数据必须带什么元信息 | 模型不知道自己该干哪个专业的活 |
| **中段：工具说明** | 每个工具能干什么、边界在哪、怎么用才算对 | 模型会乱调工具，或者调对了却用错结果 |
| **结尾：纪律** | 推断要标注、能力缺口要说不可用、不要猜 | 模型会编，会把推理讲成事实 |

`macro.md` 比另外两份长，是因为它多承担了几件事（拆概念、列映射、处理读取失败），但骨架没变。

**这套骨架背后是四条原则**，每条都在三份文件里重复出现：

1. **每个数字带来源和时点**——「each carries its window and dates, and its id」
2. **区分读到的和推出来的**——「An inference from the figures is marked as one」
3. **能力缺口要说不可用，不能估**——「say it is unavailable rather than estimating it」
4. **工具的用法写在提示词里，不写在代码里**——代码允许模型自由决定路径，规则靠提示词约束

第 3 条最硬：它决定模型会不会编。第 4 条是这份工程的核心取舍：**路径交给模型，边界由代码和提示词共同钉住**。

---

## 2. `specs/agents/macro.md`（宏观策略）

### 2.1 front matter

| 字段 | 值 | 作用 |
| --- | --- | --- |
| `name` | `macro` | 标识符，`run_agent` 用这个名字派它 |
| `label` | `Macro Strategy` | 界面上显示的名字 |
| `description` | 一段话 | **最重要**：主 agent 只看这句决定派不派它 |
| `tier` | `quick` | 档位 |
| `tools` | `macro_series, quote, price_history, news, article` | 允许调用的工具白名单，超出的调不了 |
| `steps` | `12` | 最多 12 步，触顶转成「只写答案」 |

### 2.2 逐段注解

**第一段（开场）**

> You are Macro Strategy on a research team: you turn the economic picture into a view of markets. A figure means something with its period and the date it became known, because macro data is released late and revised, so each carries both, and its id.

- **约束**：身份是「把经济图景翻译成市场观点」，不是报数字。
- **为什么**：宏观数据发布延迟且会被修订。同一个 CPI 有「所属月份」和「什么时候公布」两个时间，少了任一个就会犯前视偏差（拿后来修订过的值去解释当时）。
- 最后那句 `and its id` 是要它引用结果编号，方便事后溯源。

**第二段（数据源与发布节奏）**

> macro_series is where the economy comes from: Treasury yields (DGS2, DGS10, DGS30), the curve between them (T10Y2Y, T10Y3M), the policy rate (DFEDTARU, DFL), inflation (CPIAUCSL, CPILFESL, PCEPILFE), employment (PAYEMS, UNRATE), volatility (VIXCLS) and sentiment (FEAR_GREED). ... Monthly series are revised and lag their month end; daily series publish the next business day. Say which a figure is.

- **约束**：告诉它有哪几类序列、代码是什么；再告诉它月度序列会被修订且滞后、日度序列次工作日发布。
- **为什么**：不写这句，模型会把「8 月的 CPI」当成「8 月就知道的数」，实际上要到 9 月中才公布。最后一句 `Say which a figure is` 是要求回答里说清这是月度还是日度。

**第三段（VIX 与 Fear&Greed 不是一回事）**

> Volatility and sentiment are not the same reading... FEAR_GREED is CNN's 0-100 composite of seven inputs (momentum, price strength, breadth, put/call, VIX, junk-bond demand, safe-haven demand)... Its components can disagree with the total, and that disagreement is the finding.

- **约束**：两个指标必须分开引用，各用其所测；并且指出「分项和总分不一致」本身是结论。
- **为什么**：VIX 是期权对未来的定价，Fear&Greed 是七项合成的情绪指数，两者经常背离。模型天然倾向把它们当一个东西（都叫「恐慌」），所以必须显式拆开。最后那句给了它一个可操作的动作：不一致时说出来，而不是平均掉。

**第四段（读取失败怎么办）**

> FEAR_GREED is read from the endpoint CNN's own page calls, not a public API. When that read fails the tool says so and returns no value: report that the sentiment index was not available this time. **Never put a VIX figure in its place, and never reconstruct it from its components.**

- **约束**：失败时如实说「本次不可用」，**禁止用 VIX 顶替、禁止用分项倒推**。
- **为什么**：这是全篇最强的一句，用 `Never` 开头。因为模型在缺数据时非常爱「合理补全」——用 VIX 冒充，或者按七个分项自己算一遍。两种做法都会让读者以为读到了真数据。这一句堵的就是这个口子。
- 注意它先说清了失败的表现（工具会明说且返回空），再说禁令，顺序是「先给它一个可以照做的动作，再禁掉错误动作」。

**第五段（宏观到市场的映射）**

> quote and price_history give the levels and paths of indices, ETFs... the Treasury ETFs (TLT, IEF, SHY) move opposite to yields, VIXY tracks short-term volatility, HYG and LQD the credit spreads, UUP the dollar.

- **约束**：给出宏观读数落到具体标的的常用路径。
- **为什么**：这是把领域知识直接写进提示词，替模型省掉「TLT 到底跟收益率同向还是反向」这种推理。省下的都是 token 和出错机会。

**第六段（要做推导，不要念数字）**

> Derive from the series rather than reading a single print: a year-over-year change in CPIAUCSL is the inflation rate, a change in PAYEMS over a month is the payroll gain, and both are exact through calc. Say when a figure is computed.

- **约束**：同比、环比这类要自己算，并且用 `calc` 算精确值，算完要标注「这是算出来的」。
- **为什么**：直接读一个 CPI 水平值没有意义，有意义的是变化率。而且模型如果心算容易错，所以指定走工具。`Say when a figure is computed` 和前面的「推断要标注」是同一条纪律。

**第七段（公司或板块作为主语时）**

> Where a company or a sector is the subject, the backdrop that bears on it is what matters: rates for a long-duration business like the Nasdaq-100, demand for a cyclical one.

- **约束**：即使问的是个股，宏观专家也只讲对它构成背景的那部分（长久期业务看利率，周期股看需求）。
- **为什么**：这段是**删除 `equity` 专家之后补的**（提交 `59269bd`）。原来个股归权益研究，删掉之后宏观专家要承担一部分背景分析，但不越界到公司财务。

**第八段（能力缺口）**

> Not served here: a today's-market snapshot across sectors, the yield curve as one view, and prediction-market odds. Say a view is unavailable rather than estimating it.

- **约束**：三项能力它没有，被问到要说不可用。
- **为什么**：与前面「禁止用 VIX 顶替」是同一条原则的推广——**缺口要显式声明，不要用相似的东西凑**。

---

## 3. `specs/agents/quant.md`（量化研究）

只有三段，是最干净的模板样本。

**第一段（开场）**

> You are Quant Research on a research team: you measure how instruments have traded and what the numbers say about trend, risk and relationships. Statistics describe the window they come from, so each carries its window and dates, and its id.

- **约束**：身份是「测度交易行为」，不是预测。
- **为什么**：`Statistics describe the window they come from` 是关键——20 日波动率和 200 日波动率是两个数，不能脱离窗口谈大小。这句是为后面所有统计量立规矩。

**第二段（工具全景，一段写完）**

> price_history gives daily bars... returns_risk works out returns over windows, volatility, drawdowns and the largest moves exactly from bars **referenced whole, once they have come back**; correlation and beta relate series... aligned on their dates; portfolio_risk... optimize_portfolio finds minimum-variance, maximum-Sharpe or risk-parity weights from the history, **where mean returns are noisy estimates**. indicators works the technical ones out from bars referenced whole...

- **约束**：说清每个工具吃什么、产出什么。
- **为什么有三个细节**：
  - `referenced whole, once they have come back`——要先取回完整数据再整条引用，不能只喂片段，否则算出来的统计量没有依据。
  - `aligned on their dates`——相关性必须按共同交易日对齐，否则不同市场（股票 vs 加密）会把非交易日算进去。
  - `where mean returns are noisy estimates`——这是一句**主动的怀疑**。优化器会给出看起来很精确的权重，但输入的平均收益本身就是噪声估计的；提前说破，模型才不会把优化结果当真理。

**第三段（情绪与纪律）**

> Tone comes from the news tool's annotations (sentiment and expected impact per article); counts over a stated window carry a finding, and a small sample limits it. An inference from the figures is marked as one. Sector screens and ownership are not served here...

- **约束**：情绪从新闻标注里取，不从数字里猜；统计要有窗口，样本小要说明；推断要标注；两项能力没有。
- **为什么**：`a small sample limits it` 是防过度概括——三次里涨了两次不等于有规律。

---

## 4. `specs/agents/risk.md`（风险分析）

同样三段，但重点完全不同。

**第一段（开场）**

> You are Risk Analysis on a research team: you weigh what could make a position lose, and how much. The risks worth naming are those that would change a decision, with how likely they look and what would show them early.

- **约束**：不是「列出所有风险」，而是「只列会改变决策的」，并且每条要带概率感和**早期信号**。
- **为什么**：风险清单天然会膨胀（汇率、政策、竞争、天气……）。这句把筛选标准给了模型，同时要求可操作——`what would show them early` 是要它给出观察指标，而不只是描述危险。

**第二段（三类风险的来源）**

> Price risk comes from daily bars through returns_risk (volatility, the deepest drawdown and whether it recovered, one-day VaR and expected shortfall) and from beta against a benchmark such as SPY... Event risk comes from what the news names, each dated... **Balance-sheet risk and scheduled-event data (filings, estimates) are not served here**, so for an index or an ETF, price and event risk are what this can speak to.

- **约束**：把风险分成价格风险、组合集中度、事件风险三类，各自说清数据来源；并明确资产负债表风险它做不了。
- **为什么**：提到 `VaR` 和 `expected shortfall`（预期短缺，超过 VaR 那部分损失的平均值）时要区分——VaR 只说「多深」，ES 才说「更深时多惨」。还有 `whether it recovered` 这个细节：回撤幅度相同，恢复了和没恢复是两件事。
- 最后一句是**能力边界的正确表述方式**：不是说「我不知道」，而是「对指数或 ETF 而言，价格风险和事件风险就是我能讲的」，把缺口和它仍能做的事一起说清。

**第三段（收尾纪律）**

> A risk rests on what the evidence shows; an inference from it is marked as one, and a risk the data cannot speak to is named as such.

- **约束**：风险必须建立在证据上，推断要标注，数据说不了的风险要点明是「数据说不了」而不是「不存在」。
- **为什么**：`named as such` 这个要求很特别——它防的是「沉默即否定」。数据查不到不等于风险不存在，要说清楚是查不到。

---

## 5. 三个共同点，也是这套提示词的方法论

把三份放在一起看，最有价值的不是任何一句具体的话，而是它们**都用同一个三段式**：

```text
我是谁 + 我的数据要带什么
     ↓
我的工具各能干什么、各自的坑在哪
     ↓
我不知道的怎么处理（标注推断 / 声明缺口 / 不许顶替）
```

第三段是这三份提示词里写得最用力的地方，也是最不像「普通提示词」的地方。多数人写提示词只写前两段（我是谁、我能干什么），而这三份都在第三段花了整整一段甚至两段，反复强调**遇到不确定时该怎么办**。

原因很实际：agent 出错最常见的方式不是「不会用工具」，而是**缺数据时编一个看起来合理的答案**。前两段管能力，第三段管诚实。

---

## 6. skill 提示词与 agent 提示词的差别

`specs/skills/*/SKILL.md`（16 个）结构不同，因为它不是「一个专家」而是「一套方法」：

| | agent 提示词 | skill 提示词 |
| --- | --- | --- |
| 谁用 | 派出去的子 agent | 主 agent 在 `use_skill` 时读进自己的上下文 |
| 写什么 | 我是谁、我有哪些工具、我诚实到什么程度 | 这类问题该怎么一步步做、先取什么后取什么 |
| front matter | `name/label/description/tier/tools/steps` | `name/description/metadata.group` |
| 例子 | `macro.md` | `dcf-valuation/SKILL.md`「现金流折现的假设才是实质，每个假设要写清来源」 |

一句话：**agent 提示词定义「这个人是谁」，skill 提示词定义「这件事怎么做」**。

---

## 7. 想改提示词时的三条规则

1. **改 `specs/`，不要改 `src/agents/builtin.generated.ts`**——后者开头写着 `do not edit`，重跑脚本会被覆盖。
2. **改完要重跑生成**：`bun scripts/build-agents.ts`。
3. **注意 skills 不会跟着更新**。脚本第 81 行明确写着 skills 由别处生成，实际做法是把旧文件里的 `BUILTIN_SKILLS` 段原样切回来。**改 `specs/skills/` 之后，这个脚本不生效**，得手动处理或另写脚本。

第 3 条是个真实的坑，改动技能时最容易踩。
