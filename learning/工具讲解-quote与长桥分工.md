# 谁在取数据：quote 与长桥的分工

> **这份文档回答什么**：`quote.ts` 和长桥 SDK 到底谁干什么，边界在哪。
>
> **一句话答案**：长桥只管"发一个 HTTP 请求、把 SDK 的字段翻译成内部格式"；`quote.ts` 管"模型怎么用、结果怎么给、错了怎么说"。一个管取数，一个管表达。

---

## 1. 先看全链路：一次 quote 调用经过五层

```text
模型说：{"symbols": ["QQQ","SPY"]}
   │
   ▼
① quote.ts          ← 工具层：校验参数、去重、组装返回值
   │
   ▼
② router.ts         ← 路由层：这个能力该找谁（quotes → longbridge）
   │
   ▼
③ longbridge/provider.ts  ← 适配层：符号转换、调用 SDK、字段翻译、错误归类
   │
   ▼
④ 长桥 SDK / HTTP   ← 真网络请求
   │
   ▼
⑤ 长桥服务器
```

**各层的职责，一句话说清：**

| 层 | 文件 | 管什么 | 不管什么 |
| --- | --- | --- | --- |
| 工具层 | `src/tools/quote.ts` | 模型怎么用、结果怎么写给人看 | 不知道数据从哪来 |
| 路由层 | `src/data/router.ts` | 这个能力找谁（哪个 provider） | 不知道 provider 内部怎么实现 |
| 适配层 | `src/data/longbridge/provider.ts` | 符号转换、字段翻译、错误归类、限频 | 不知道模型存在 |
| 传输层 | 长桥 SDK | 拼 URL、签名、发请求、解析响应 | 什么都不知道 |

**关键点：`quote.ts` 里没有一行代码提到"长桥"。** 它拿到的是一个叫 `quotes` 的接口，有 `quote()` 和 `many()` 两个方法。谁实现这个接口，无所谓。

---

## 2. 长桥层具体做了什么（`provider.ts`，403 行）

### 2.1 符号转换

```typescript
export function longbridgeSymbol(symbol: string): string {
  return /\.(US|HK|SH|SZ)$/i.test(symbol) ? symbol.toUpperCase() : `${symbol.toUpperCase()}.US`;
}

// "QQQ"     → "QQQ.US"
// "700.HK"  → "700.HK"
// "aapl"    → "AAPL.US"
```

长桥要求明确的交易所后缀。模型习惯说 `QQQ`，中间要有人补 `.US`。**这个"翻译"必须在适配层做，不能放到工具层**——否则工具层就绑死了长桥的格式，换成别家就不能用了。

### 2.2 字段翻译

长桥返回的字段名是这样的：

```typescript
type LongbridgeQuote = {
  lastDone?: Decimalish;      // 最新价
  prevClose?: Decimalish;     // 昨收
  open?, high?, low?, volume?
  timestamp?: Date;
  tradeStatus?: number;       // 0 normal, 1 halted, 2 delisted...
};
```

`toQuote()` 把它翻成内部统一结构：

```typescript
function toQuote(answer: LongbridgeQuote): Quote {
  const price = num(answer.lastDone);
  const previous = num(answer.prevClose);
  return {
    quote_kind: "last",
    price,                                    // ← lastDone
    previous_close: previous,                 // ← prevClose
    change_percent: price && previous          // ← 自己算
      ? Number((((price - previous) / previous) * 100).toFixed(4)) : null,
    market_state: tradeStatusName(answer.tradeStatus),  // 数字 → "normal"/"halted"
    day: { open, high, low, close: price, volume },
    range_52w: null,                          // ← 长桥不给，明确设 null
  };
}
```

**三个要点：**

**① `change_percent` 是这边算的，不是长桥给的。** 长桥只给最新价和昨收，涨跌幅要自己算。算的时候还做了两条保护：价格为空时返回 null，昨收为 0 时也返回 null（否则除零）。

**② `tradeStatus` 要翻译成词。** 长桥给的是数字 `0/1/2/3...`，直接给模型看是没意义的。`tradeStatusName()` 把它们翻成 `normal`、`halted`、`delisted`、`fuse`（熔断）等。

**③ 长桥没有的字段，明确写 `null`。** `range_52w: null` 就是告诉上层"这个字段长桥不提供"。到了工具层，`compact()` 会把这个 null 删掉，模型看到的是"没有这个字段"，而不是"52 周区间是空"。

### 2.3 限频（这是长桥层最重要的活）

```typescript
// 长桥对行情接口限频：两次调用间隔至少 20ms（code=429003），每秒不超过 10 次。
const GAP_MS = 30;
let tail: Promise<unknown> = Promise.resolve();
const paced = <T>(work: () => Promise<T>): Promise<T> => {
  const next = tail.then(async () => {
    await new Promise((resolve) => setTimeout(resolve, GAP_MS));
    return work();
  });
  tail = next.catch(() => undefined);   // 前一个失败也不能卡住后面
  return next;
};
```

**这段为什么必须在适配层**：因为 20ms/次的限制是**长桥特有的**。换一个数据源（比如 Yahoo）限制可能完全不同。写在适配层，换源时不用改工具。

注意 `tail = next.catch(...)` 那一行——它让队列在某个请求失败后还能继续往下走，不会整队卡死。

### 2.4 错误归类

```typescript
const guarded = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await paced(work);
  } catch (error) {
    const text = errorText(error);
    if (/token invalid|401004|\b401\b/i.test(text)) {
      throw new DataError("invalid", "长桥的 access token 无效或已过期...", { source: NAME });
    }
    if (/429003|429/.test(text)) {
      throw new DataError("rate_limited", "长桥限频：...", { source: NAME });
    }
    throw new DataError("unavailable", "长桥请求失败：...", { source: NAME });
  }
};
```

长桥返回的是 HTTP 状态码和错误字符串。适配层把它们归成系统认识的七种错误类型：

| 系统类型 | 含义 | 上层会怎么做 |
| --- | --- | --- |
| `invalid` | 凭据无效 | 告诉用户去重新获取 token |
| `rate_limited` | 被限频 | 可以重试；或者告诉模型"稍后再试" |
| `unavailable` | 服务不可达 | 如果有备用源，切换到备用源 |
| `no_data` | 有这个标的但没数据 | 让模型知道"查到了但没数" |
| ... | | |

**这一步是"把 HTTP 细节翻译成业务语义"。** 模型不该看到 `429003` 这种字符串，它该看到"数据源限频了，可以稍后再试"。

---

## 3. 工具层具体做了什么（`quote.ts`）

对照着看，`quote.ts` 完全不关心上面那些事。它关心的是：

| 它做的事 | 为什么必须在工具层 |
| --- | --- |
| 参数校验（1–20 个） | 这是"模型能给什么"的约定，与数据源无关 |
| 去重 `new Set(symbols)` | 模型可能重复给同一个标的，浪费调用 |
| 分单/多两条路 | 对应两个不同的接口形状，但出口统一 |
| `compact()` 删 null、加星期 | 优化模型可读性 |
| `provenance` 带 `as_of` | 让答案能溯源，模型据此判断数据新鲜度 |
| `render()` 控制字符预算 | 上下文窗口的约束，与数据源无关 |
| `preview` 画表给人看 | 界面需求 |
| `label` / `summary` 说人话 | 界面需求 |

**共同点：全是"表达"和"约束"，没有一条是"怎么发请求"。**

---

## 4. 一个具体例子对照

查 QQQ 的价格：

| 步骤 | 长桥层做的事 | 工具层做的事 |
| --- | --- | --- |
| 1 | — | 校验 `symbols=["QQQ"]` 合法 |
| 2 | — | 去重，得 `["QQQ"]` |
| 3 | `longbridgeSymbol("QQQ")` → `"QQQ.US"` | — |
| 4 | 排队，等 30ms | — |
| 5 | 调 `ctx.quote(["QQQ.US"])` 发 HTTP | — |
| 6 | 拿到 `{lastDone: 612.3, prevClose: 603.1, tradeStatus: 0, timestamp}` | — |
| 7 | `toQuote()` 翻译 → `{price:612.3, change_percent:1.53, market_state:"normal", range_52w:null}` | — |
| 8 | — | `compact()` 删掉 null，日期加星期 |
| 9 | — | 组装 `payload` + `provenance{source:"长桥", as_of:"2026-12-05"}` |
| 10 | — | 引擎记录成 `e7` |
| 11 | — | `render()` 写成带预算的文本 |
| 12 | — | 生成摘要 `QQQ 612.3 +1.53%` 给人看 |

**看第 3–7 步和第 8–12 步的分界**：前者是"把长桥的东西变成内部的东西"，后者是"把内部的东西变成模型和人的东西"。

---

## 5. 为什么非要分两层

### 5.1 换数据源不用改工具

你 fork 的 `routes.ts` 现在长这样：

```typescript
export type ProviderName = "longbridge" | "macro";
export const ROUTES = {
  quotes: ["longbridge"],
  priceHistory: ["longbridge"],
  news: ["longbridge"],
  ...
};
```

上游版本是 `["tauric", "yahoo"]`——两个源，主源失败自动切副源。**框架完全一样，只是这张表不同**。要换回 Tauric，或者在长桥前面加一个源，只改这张表，`quote.ts` 一行不动。

### 5.2 有些能力现在没人提供

注意 `routes.ts` 里这些空数组：

```typescript
statements: [],      // 财报
filings: [],         // SEC 文件
profiles: [],        // 公司简介
ownership: [],       // 持股
corporateActions: [],
technicals: [],
instruments: [],
syntheses: [],
crossSections: [],
markets: [],
predictionMarkets: [],
```

**意思是"这些能力在当前部署里没有数据源"**。但对应的工具（`statements`、`filings`、`profile` 等）**仍然注册着、仍然出现在模型可调用的列表里**。模型调它们时会收到一句"这个能力当前不可用"，而不是报错崩溃。

这套设计的价值在这里：**工具描述是稳定的，数据源是可插拔的**。今天没接 SEC，明天接上，模型那边的行为自动就有了。

### 5.3 错误能被分层处理

`router.ts` 拿到 `rate_limited` 会尝试下一个源；`registry.ts` 拿到会把它变成模型能读的一句话；`recovery.ts` 拿到 `rate_limited` 可能会退避重试。

如果长桥层直接把 HTTP 错误抛出去，上面三层都不知道该怎么处理。

---

## 6. 一个反例：如果合成一层会怎样

假设把工具层和适配层合并，`quote.ts` 里直接写：

```typescript
async run({ symbols }) {
  const ctx = await longbridgeQuoteContext();
  const answers = await ctx.quote(symbols.map(s => `${s}.US`));
  return answers.map(a => ({ price: a.lastDone, ... }));
}
```

会立刻出四个问题：

1. **换源要改工具**。想加 Yahoo 做备用，得在这里写 if-else。
2. **限频逻辑无处安放**。20ms 队列要么写在这里（每个工具都要复制一遍），要么漏掉。
3. **字段翻译散落各处**。`lastDone` 这种字段名会出现在每一个工具里。
4. **无法测试**。想用假数据测 `quote.ts`，得 mock 整个长桥 SDK；分层之后只要传一个假的 `Quotes` 对象。

第 4 点最实际——这就是为什么 `factory.ts` 里能写：

```typescript
export function dataProviders(settings, clock): Providers {
  return {
    longbridge: longbridgeProvider(longbridgeContexts()),
    macro: macroProvider(),
  };
}
```

一个函数换掉全部数据源。评测时传假的，生产时传真的，`quote.ts` 不知道区别。

---

## 7. 一句话总结

```text
长桥层：把长桥的语言翻成系统的语言（符号、字段、错误、频率）
工具层：把系统的语言翻成模型和人的语言（可读文本、可追溯来源、界面摘要）
```

两边都在做"翻译"，但**翻的方向相反**，所以必须是两层。

判断某个逻辑该放哪一层，问一句就够：**"这条逻辑是不是只有长桥才需要？"** 是就放适配层（比如 `.US` 后缀、20ms 限频、`429003` 错误码）；不是就放工具层（比如删 null、加星期、字符预算）。

---

## 8. 顺带：现在的局限

看 `toQuote()` 的返回值，有几个字段是写死的：

```typescript
instrument: { key: null, name: null, currency: "USD" },   // 币种永远 USD
price_basis: "unadjusted",                                // 永远不复权
range_52w: null,                                          // 永远没有
```

**这就是当前数据源的能力边界**：长桥 SDK 的报价接口不给 52 周区间和总市值，所以 `quote.ts` 的 `preview` 里那两列（`52w`、`cap`）**实际永远是空的**。

这不是 bug，是接数据源时的真实取舍：宁可字段空着，也不去别的源拼凑。要补上，得在适配层加一次额外的调用，或者换一个字段更全的数据源。
