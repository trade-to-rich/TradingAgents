# 工具到底做了什么：拿一根 K 线跟到底

> **这份文档回答什么**：先放一个真实的原始数据进来，然后一路看到它变成模型读到的文字。每一步都写"进来了什么、出去了什么"，不讲流程概念。
>
> **为什么换成这种写法**：前面讲的是"调用经过哪几步"，那是流程视角。你真正想看的是——**一个工具拿到原始数据后，到底动过哪些手脚**。这篇就盯住这一个问题。

---

## 0. 场景设定

模型想知道 QQQ 最近三个月的走势，于是调用：

```json
{
  "name": "price_history",
  "args": {"symbol": "QQQ", "period": "3mo"}
}
```

下面跟着这批数据走完全程。

---

## 1. 长桥回来的原始数据长这样

假设长桥给了三个交易日的 K 线（真实是 60 多根，取三天便于看清）：

```json
{
  "symbol": "QQQ.US",
  "bars": [
    {"timestamp": "2026-12-03T21:00:00Z", "open": "603.10", "high": "618.90", "low": "601.20", "close": "612.30", "volume": 45123000, "tradeStatus": 0},
    {"timestamp": "2026-12-04T21:00:00Z", "open": "612.50", "high": "615.00", "low": "608.10", "close": "609.80", "volume": 39870000, "tradeStatus": 0},
    {"timestamp": "2026-12-05T21:00:00Z", "open": "610.00", "high": "621.40", "low": "609.50", "close": "620.10", "volume": 51240000, "tradeStatus": 0}
  ],
  "tradeSessions": "regular"
}
```

**注意三件事**，后面每一步都在解决它们带来的问题：

1. 价格是**字符串** `"612.30"`，不是数字（长桥 SDK 用 Decimalish，避免浮点误差）
2. 日期是**完整时间戳** `2026-12-03T21:00:00Z`，还带时区
3. 字段名是长桥的叫法（`timestamp`、`tradeStatus`），不是系统内部的叫法

---

## 2. 工具做的第一件事：把"长桥的形状"变成"系统的形状"

**这一步在 `src/data/longbridge/provider.ts`，不在工具文件里。**

```typescript
// 简化的实际代码
const bars = answers.map((answer) => ({
  date: isoDate(answer.timestamp),        // "2026-12-03T21:00:00Z" → "2026-12-03"
  open: num(answer.open),                 // "603.10" → 603.1（字符串转数字）
  high: num(answer.high),
  low: num(answer.low),
  close: num(answer.close),
  volume: answer.volume ?? null,
  revision: answer.tradeStatus === 0 ? "final" : "provisional",  // 0 → "final"
}));
```

**具体动了三处手脚：**

| 原始 | 变成 | 为什么 |
| --- | --- | --- |
| `"612.30"`（字符串） | `612.3`（数字） | 后面要算涨跌幅，字符串没法算 |
| `"2026-12-03T21:00:00Z"` | `"2026-12-03"` | 日线只要日期，时间戳多余；而且 21:00Z 是纽约 16:00 收盘，取日期刚好是当天 |
| `tradeStatus: 0` | `revision: "final"` | 数字 0 对模型没意义；"final" 表示这根 K 线不会再改 |

**到这里，数据从"长桥的语言"变成了"系统的语言"**——字段名统一了，类型统一了，但还只是内部中间态，模型还看不到。

---

## 3. 工具做的第二件事：判断这批数据能不能直接用

这是工具文件里真正开始有判断的地方，`price-history.ts` 第 119–149 行。**它要先回答四个问题，任何一个答案不理想，都要在结果里说明。**

### 3.1 问：这是股票还是汇率？

```typescript
const { kind } = parseInstrument(symbol);
...
if (kind === "fx") return referenceRates(history, symbol, period, windowOf(period, to), signal);
```

**为什么要分**：EUR/USD 这种汇率没有"成交量"，而且它的变化要按**基点差**算，不是按百分比。所以走完全不同的分支。

**如果没做这个判断会怎样**：汇率 1.0850 → 1.0920，用百分比算出来涨 0.645%；但交易员说"涨了 70 个点"。数字没错，说法错了。

### 3.2 问：这根 K 线是最终版还是会被改？

```typescript
if (coverage.missing_sessions)
  notes.push(`sessions the source flags as missing or not complete: ${coverage.missing_sessions}`);
```

```typescript
const because = incompleteBecause(coverage);
```

`incompleteBecause` 的实现：

```typescript
function incompleteBecause(coverage: DailyBars["coverage"]): string {
  if (coverage.complete_reason === "insufficient_history" && coverage.history_from)
    return `the source's history starts ${coverage.history_from}`;
  return coverage.complete_reason ?? "";
}
```

**它在做翻译**：长桥说 `complete_reason: "insufficient_history"`，工具把它翻成一句人话——**"数据源的历史从 2024-01-15 才开始"**。

**为什么必须说**：如果模型要 3 个月数据，但数据源只有 40 天，那"3 个月涨幅"就是假的。模型不知道这件事，就会算出一个看似精确的错误答案。工具的责任就是**把"数据不全"这件事变成一句模型读得懂的话**。

### 3.3 问：这串数字是价格还是利率？

```typescript
const rates = RATES.has(answer.data.instrument?.classification?.instrument_type ?? "");
if (rates) {
  notes.push("These values are rates: their changes are differences in percentage points, not returns.");
}
...
quoted_as: rates ? "rate" : "price",
```

**这是最容易被忽略、后果最严重的一处。**

国债收益率 4.25 → 4.31，如果你按"涨了 1.4%"来理解就全错了——它是**涨了 6 个基点**（4.31 − 4.25 = 0.06 个百分点）。

所以工具做两件事：
- 在 `notes` 里写一句警告，让模型知道
- 在 `quoted_as` 字段里明确标记 `"rate"`

而后面渲染和预览会读这个字段，用不同方式显示变化（差异 vs 百分比）。

### 3.4 问：这是连续合约吗？

```typescript
if (answer.data.instrument?.continuous) {
  notes.push(
    "A continuous front-month series: the roll dates are not marked, so a change across a roll compares different contracts.",
  );
}
```

**问题在哪**：连续期货合约（比如一直取"最近月"的原油）在移仓那天，价格会突然跳一大截——那不是行情，是换了张合约。如果不知道，就会算出一个根本不存在的"暴跌"。

**工具做了两件事**：在 notes 里写明这件事，并且**不在结果里标出哪些日子是移仓日**（因为数据源没给这个信息）。所以它选择诚实地说"我没能力告诉你哪段是换合约"，而不是装作没问题。

---

## 4. 工具做的第三件事：把一根一根的 K 线，转成"一列一列"

这是工具里最核心的一次数据变形，`columnsOf()` 第 304 行：

```typescript
function columnsOf(bars) {
  return {
    dates:  bars.map((bar) => bar.date),
    opens:  bars.map((bar) => bar.open ?? null),
    highs:  bars.map((bar) => bar.high ?? null),
    lows:   bars.map((bar) => bar.low ?? null),
    closes: bars.map((bar) => bar.close ?? null),
    volumes: bars.map((bar) => bar.volume ?? null),
    ...
  };
}
```

**进来的是这样（按"行"组织）：**

```json
[
  {"date":"2026-12-03", "open":603.1, "high":618.9, "low":601.2, "close":612.3, "volume":45123000},
  {"date":"2026-12-04", "open":612.5, "high":615.0, "low":608.1, "close":609.8, "volume":39870000},
  {"date":"2026-12-05", "open":610.0, "high":621.4, "low":609.5, "close":620.1, "volume":51240000}
]
```

**出去的是这样（按"列"组织）：**

```json
{
  "dates":  ["2026-12-03", "2026-12-04", "2026-12-05"],
  "opens":  [603.1, 612.5, 610.0],
  "highs":  [618.9, 615.0, 621.4],
  "lows":   [601.2, 608.1, 609.5],
  "closes": [612.3, 609.8, 620.1],
  "volumes":[45123000, 39870000, 51240000]
}
```

**为什么要这样转，这是整个文件里最重要的一个决定。**

### 4.1 因为下游工具全都按"列"取数

看 `calc` 的参数说明：

```text
closes[-1]        最后一根收盘价
closes[-20:]      最近 20 根收盘价
mean(closes)      所有收盘价的平均
```

再看 `returns_risk` 的描述：

```text
Reference the whole result in returns_risk and beta for returns, volatility, drawdown...
```

**下游要的是"一整列收盘价"，不是"一堆带日期和成交量的对象"。** 如果保持按行组织，模型每次都得写 `bars.map(b => b.close)` 这种表达式——而 `calc` 的表达式语言根本不支持这种写法。

### 4.2 顺带解决了三个问题

```typescript
opens: bars.map((bar) => bar.open ?? null),
```

这个 `?? null` 在处理**缺失值**。某一根 K 线可能没有开盘价（数据源缺数据），`?? null` 把它变成明确的 null，而不是让数组长度错位。

**长度对齐是一件必须保证的事**：`closes` 有 60 个，`dates` 也必须 60 个。只要有一个错位，`closes[-1]` 取到的就不是最后一天。所以每个列表都从同一批 bars 逐个 `map` 出来，长度天然一致。

### 4.3 `states` 这一列在处理"哪根不靠谱"

```typescript
/** A bar not final yet, or a field the source flags, in words; null for a final bar. */
states: z.array(z.string().nullable()),
```

这一列每个位置要么是 `null`（这根没问题），要么是一句话（这根有什么问题）。比如：

```json
"states": [null, "not final yet", null]
```

**这是把"逐根的可靠性"和"逐根的数字"分开存**。下游算波动率时，如果用了 "not final yet" 那根，算出来的数会变。有了这一列，模型可以选择跳过它。

---

## 5. 工具做的第四件事：组装成"模型能读的最终形状"

```typescript
const payload = {
  symbol,                                          // "QQQ"
  instrument: instrumentLine(answer.data.instrument), // "QQQ (Invesco QQQ Trust)"
  currency: "USD",
  interval: "daily",
  price_basis: "adjusted",                         // ← 注意这里
  from: "2026-09-05",
  through: "2026-12-05",
  complete: true,
  notes: [...],                                    // 前面那四条判断的产出一部分在这
  quoted_as: "price",
  earlier: "price_history with end=2026-09-04, period=3mo",  // ← 往前翻页的指令
  ...columnsOf(bars),
};
```

逐个看这些字段在解决什么问题：

| 字段 | 解决什么 |
| --- | --- |
| `instrument` | 让模型知道 QQQ 到底是什么，不只是个代码 |
| `price_basis: "adjusted"` | **关键**：价格是复权后的（拆股、分红已调整）。不复权的价格在拆股日会有假暴跌 |
| `from` / `through` | 这批数据覆盖哪一段 |
| `complete: true` | 是否完整覆盖了请求的区间 |
| `notes` | 那些无法用字段表达的警告（连续合约、缺失交易日、利率） |
| `quoted_as` | 价格还是利率，决定下游怎么算变化 |
| `earlier` | **这是操作指令，不是数据**——告诉模型"想要更早的数据，就照这个参数再调一次" |

### 5.1 `earlier` 这个字段值得单独说

```typescript
const earlier = answer.data.earlier_end
  ? `price_history with end=${answer.data.earlier_end}, period=${period}`
  : undefined;
```

它的值是一句完整的话：

```text
price_history with end=2026-09-04, period=3mo
```

**工具在这里做的不只是"给数据"，还给了"下一步怎么取"。**

为什么要这样：模型想知道一年的走势，但一次只能取 3 个月。与其让它自己推算"该用什么参数翻页"，不如直接把下次该用的参数写好。**这是把"分页协议"从知识变成现成的指令。**

---

## 6. 工具做的第五件事：写摘要

```typescript
summary: message("tool.bars", {
  count: bars.length,
  through: withWeekday(coverage.through),
}),
```

模板是：

```typescript
`${count} ${interval} bars to ${through}`
```

结果是：

```text
63 daily bars to 2026-12-05 (Friday)
```

**这一行是给终端里的人看的，不是给模型的。**

注意 `withWeekday(...)`：把 `2026-12-05` 变成 `2026-12-05 (Friday)`。**多加这 9 个字符，是因为模型算星期几经常错**，不如直接告诉它。

---

## 7. 最后：模型看到的完整文本

把上面所有东西拼起来，经过渲染器（`table` 那条路径），模型读到的是：

```text
[e7] price_history QQQ (as of 2026-12-05 (Friday); reference its data as {"ref":"e7","path":"<field>"})
source: 长桥
63 daily bars to 2026-12-05 (Friday)
instrument: QQQ (Invesco QQQ Trust)
price_basis: adjusted
from: 2026-09-05
through: 2026-12-05
complete: true
quoted_as: price
earlier: price_history with end=2026-09-04, period=3mo
dates,opens,highs,lows,closes,volumes,states
2026-10-06,604.20,609.80,601.10,606.50,38201000,
2026-10-07,606.70,612.30,605.90,611.20,41012000,
...
2026-12-05,610.00,621.40,609.50,620.10,51240000,
```

**逐行看它到底给了模型什么：**

| 行 | 作用 |
| --- | --- |
| `[e7] price_history QQQ (as of ...)` | 标题：这条记录叫 e7，是 QQQ 的，最新到哪天，怎么引用它 |
| `source: 长桥` | 谁给的 |
| `63 daily bars to ...` | 摘要（其实这行原文里是 summary，模型读到的文本里用 head 代替） |
| `instrument / price_basis / from / through / complete` | 元信息：是什么、怎么算的、覆盖哪段、全不全 |
| `quoted_as: price` | 是价格还是利率 |
| `earlier: ...` | **下一步该怎么翻页** |
| `dates,opens,highs,...` | 表头 |
| 后面 60 多行 | 实际数据，一行一天 |

---

## 8. 回头看：工具到底做了什么

把上面五件事列出来：

| # | 做了什么 | 具体动作 | 如果没做会怎样 |
| --- | --- | --- | --- |
| 1 | **翻译来源格式** | 字符串转数字、时间戳转日期、状态码转词 | 下游没法算，因为拿到的是字符串 |
| 2 | **判断数据能不能直接用** | 分股票/汇率、查是否完整、查是价格还是利率、查是否连续合约 | 汇率按百分比算、利率按收益率算、换合约当暴跌 |
| 3 | **改变数据组织方式** | 从"一行一根"转成"一列一项" | 下游 `closes[-1]` 这种写法用不了 |
| 4 | **组装语义** | 加 `price_basis`、`complete`、`quoted_as`、`notes`、`earlier` | 模型不知道价格复权了没、数据全不全、下一步怎么翻 |
| 5 | **写人话摘要** | `63 daily bars to 2026-12-05 (Friday)` | 终端里看不到有用的进度提示 |

**一句话：工具不是"取数据的通道"，是"把原始数据加工成模型能正确使用的东西"。**

取数据只是第一步。真正花时间的是后面四步——**这些活没有任何一个能交给模型自己做，因为它拿到的只有最终结果，看不到中间那些陷阱。**

---

## 9. 为什么这些活不能交给模型

假设工具什么都不做，直接把长桥的原始 JSON 丢给模型：

```json
{"symbol":"QQQ.US","bars":[{"timestamp":"2026-12-03T21:00:00Z","open":"603.10",...}]}
```

模型会遇到六个问题，全都答不对或者要花很多 token 去猜：

| 问题 | 模型会怎么猜 | 后果 |
| --- | --- | --- |
| `"612.30"` 是字符串，能直接算吗？ | 有时转，有时报错 | 算出来的数不稳定 |
| `21:00:00Z` 是哪天？ | 可能算成 12-04（如果按本地时区） | 日期错一天，整个时间序列错位 |
| `tradeStatus: 0` 是什么意思？ | 不知道，忽略 | 用了会被修订的数据 |
| 这 60 根是 3 个月的全部吗？ | 无法知道 | 可能只拿到 40 天，还当成 3 个月 |
| 价格复权了吗？ | 无法知道 | 拆股日的假暴跌被当成真实下跌 |
| 想看更早的怎么办？ | 瞎试 `period` 参数 | 浪费好几轮调用 |

**这些问题的共同点：答案不在数据里，在"这批数据是怎么产生的"这个上下文里。** 模型只能看到结果，看不到过程，所以必须由工具把过程信息写进结果。

---

## 10. 对照另一类工具：`calc` 做了什么

`calc` 完全不碰网络，但它同样在做"加工"，不是纯粹转发：

```typescript
async run({ expression, values }) {
  const result = evaluate(expression, values);
  if ("error" in result) throw new ToolRefusalError(`calc: ${result.error}${HINT}`);
  const { value } = result;
  return {
    payload: { expression, value: typeof value === "number" ? value : [...value] },
    provenance: { source: "computed", syncs: true },
    summary: typeof value === "number" ? displayNumber(value) : ...,
  };
}
```

**它做的三件事：**

1. **算**——`evaluate` 真的把表达式算出来（这部分在 `src/compute/expression.ts`）
2. **保留精度**——`value` 留完整精度（后面还要接着算），`summary` 用 `displayNumber` 去掉浮点噪声（`0.30000000000000004` → `0.3`）
3. **算不出来时说清为什么**——`ToolRefusalError` 带一段 `HINT`，告诉模型正确的写法

**所以 `calc` 和 `price_history` 做的事情是同一类**：把"用户/模型的意图"变成"可靠的结果"，中间那些容易出错的细节由工具消化掉。

区别只在：一个处理网络数据，一个处理算术。**"工具"这个抽象的含义是"可信的加工站"，不是"接口包装"。**

---

## 11. 你可以自己验证的两件事

**验证一：看看原始数据和加工后的差别**

跑一次带 `--json` 的命令，把 `tool.completed` 事件里的 `chars`（原始长度）和实际文本长度对比。价格数据经过列转换后，字符数会明显变化（去掉了字段名、去掉了时间戳）。

**验证二：看看 `states` 列真的会出现**

找一只当天还没收盘的股票，查 `price_history`。最后一行 `states` 应该不是空的，而是 `not final yet` 之类。这证明工具确实在逐根判断可靠性，而不是一刀切。

---

## 12. 一句话总结

```text
工具做的事 = 把"别人家的数据"变成"模型能用对的数据"

翻译格式   → 不然算不了
判断可信   → 不然算错了还不知道
重排结构   → 不然下游取不了
补上语义   → 不然模型不知道前提
写清摘要   → 不然人看不懂
```

**取数据只是入场券，后面四件才是工具存在的理由。**
