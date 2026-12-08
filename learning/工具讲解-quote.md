# 单个工具怎么读：以 quote.ts 为例

> **这份文档回答什么**：`src/tools/quote.ts` 这 165 行到底做了什么，以及为什么这么写。学会读这一个，其余 30 多个工具都是同一套结构。
>
> **读法**：先看第 1 节的"一个工具要交几样东西"，再逐节看 quote 怎么交。每节先说人话，再给代码。

---

## 1. 先说结论：这个文件只干三件事

`quote` 工具的全部职责，就是把"我要几个标的的最新报价"这个请求，变成模型能读、人能看、事后能追的一段结果。

具体分三步：

```text
① 收请求    模型给一串标的（最多 20 个）
② 取数据    调数据源，一次查多个（quotes.many）或查一个（quotes.quote）
③ 交结果    三份东西：给模型读的文本、给记录用的 evidence、给人看的摘要
```

**它自己不算任何东西，也不缓存任何东西。** 取数交给 `Quotes` 这个接口，它只负责"组织请求"和"组织回答"。

---

## 2. 一个工具必须交哪几样东西

看 `src/tools/tool.ts` 的定义，任何工具都要声明以下几块，缺一不可：

| 声明 | 作用 | quote 里对应的值 |
| --- | --- | --- |
| `name` | 模型调用的名字 | `"quote"` |
| `description` | 模型决定要不要调的依据 | 一段话，说明能查什么 |
| `kind` | data / compute / agent / control | `"data"`（要联网取数） |
| `parallelSafe` | 能不能与其他调用并行 | `true` |
| `input` | 参数 schema（zod） | `symbols`：1–20 个标的 |
| `output` | 返回数据的 schema | `QUOTES`：quotes 数组 + errors 数组 |
| `run()` | 真正干活的函数 | 见第 4 节 |
| `render()` | 把数据写成模型读的文本 | 见第 5 节 |
| `preview` | 给人看的表格预览 | 见第 6 节 |
| `label()` | 这一行叫什么 | 标的列表 |

**前六项是"契约"，后四项是"表达"**——契约管正确性，表达管可读性。

---

## 3. 输入与输出：先定形状

### 3.1 输入只有一个参数

```typescript
input: z.object({
  symbols: z.array(instrument).min(1).max(20).describe("The instruments, one or several"),
}),
```

**为什么只给一个 `symbols` 数组**：查 1 个和查 20 个是同一个动作，没必要分两个工具。上限 20 是因为数据源一次最多给这么多。

注意用的是 `instrument` 而不是普通字符串——它是个更严的类型（受 `tool-text.ts` 里的约束），能把"QQQ"、"/ES"、"BTC-USD" 这类不同市场的标识符都识别出来。

### 3.2 输出分两块，这是整个设计的核心

```typescript
const QUOTES = z.object({
  quotes: z.array(z.looseObject({ symbol: z.string(), price: z.number().nullable().optional() })),
  /** Instruments without a quote, and why. */
  errors: z.array(z.object({ symbol: z.string(), message: z.string() })),
});
```

**为什么要把 `errors` 和 `quotes` 放在同一层**：因为查 20 个标的时，可能有 17 个成功、3 个失败。如果整个请求要么全成功要么全失败，那 17 个拿到的数据就白费了。所以设计成**部分成功**：

```text
查 [QQQ, SPY, 不存在的代码]  →
  quotes: [QQQ 的数据, SPY 的数据]
  errors: [{symbol: "不存在的代码", message: "no such instrument"}]
```

这个 `errors` 还会往下传（第 4.1 节），最终变成模型能读懂的一句"这个标的没查到"。

**注意 `looseObject`**：它允许对象里有多余的字段。因为真实报价返回的字段远不止 `symbol` 和 `price`，用严格 schema 会把整条判失败。这里只声明"至少要有什么"。

---

## 4. `run()`：唯一真正干活的地方

```typescript
async run({ symbols }, { signal }) {
  const asked = [...new Set(symbols)];   // ← 去重
  if (asked.length > 1) { ... }          // ← 多个，走批量
  const only = asked[0];                  // ← 单个，走单查
  ...
}
```

### 4.1 为什么要分两条路

看起来查一个和查多个可以合并，但代码故意分开：

| | 两个以上 | 一个 |
| --- | --- | --- |
| 调用的方法 | `quotes.many(asked)` | `quotes.quote(only)` |
| 返回结构 | 带 `errors` 数组 | 直接是数据 |
| 摘要写成 | `每个标的的 headline 用分号连接` | 只有那条 headline |
| `provenance.subject` | 不设 | 设成那个标的 |

原因在 `loader` 层：批量接口和单个接口在数据源那边就是两个不同的端点，返回结构也不一样（批量要告诉你哪个失败了）。工具层不假装它们一样，而是各自处理，最后统一成同一个 `payload` 形状。

**这就是"适配器"该有的样子**：内部两条路，出口一个形状。

### 4.2 `compact()` 做了件很关键的事

```typescript
function compact(quote: Quote): Record<string, unknown> {
  const picked = {
    instrument: instrumentLine(quote.instrument),
    quote_kind: quote.quote_kind,
    price: quote.price,
    ...
    session_date: quote.session_date ? withWeekday(quote.session_date) : quote.session_date,
    ...
  };
  return Object.fromEntries(
    Object.entries(picked).filter(([, value]) => value !== null && value !== undefined),
  );
}
```

两个动作：

**一是挑字段**。原始报价有二十多个字段，`compact` 只留模型真正关心的。不重要的字段（比如数据源内部的 `field_states`）留着只会占 token。

**二是去掉 null**。`filter` 那行把所有空值删掉。这不是为了好看——**空值会误导模型**。如果一个字段是 `price: null`，模型可能理解成"价格是 0"或"价格没变化"，而实际意思是"这个数据取不到"。删掉它，模型看到字段不存在，就更可能去问而不是瞎猜。

**三是给日期加星期**：

```typescript
session_date: quote.session_date ? withWeekday(quote.session_date) : quote.session_date,
```

`2026-11-06` 变成 `2026-11-06 (Friday)`。为什么要多这五个字符？因为**模型算星期几经常算错**。与其让它自己去推，不如直接告诉它。这是"替模型省掉容易出错的推理"的典型做法。

### 4.3 `provenance` 是给"事后追溯"用的

```typescript
provenance: provenanceOf(answer, { as_of: latestDate(found.map((one) => dateOf(one.quote))) }),
```

`provenance` 记录四件事：

| 字段 | 存什么 | 谁看 |
| --- | --- | --- |
| `source` | 哪个数据源给的（Tauric / Yahoo / 长桥） | 最终答案的"数据来源"那一行 |
| `after` | 在它之前失败了哪些源 | 排查"为什么用了备用源" |
| `notes` | 读者必须知道的提示（比如"用了备用源"） | 直接进模型的上下文 |
| `as_of` | 这份数据描述到哪天 | 防"把昨天的价格当今天的" |

**`as_of` 的算法值得注意**：

```typescript
latestDate(found.map((one) => dateOf(one.quote)))   // 取所有标的里最晚的那个日期
```

查 20 个标的，它们的报价日期可能不一样（美股收盘了，但加密货币 24 小时交易）。这里取**最晚的**作为整体时点，同时注释也说了"each quote carries its own date"（每条报价自己带日期）。这是个权衡：整体时点给一个粗略的"这份数据新鲜到哪天"，但细节仍在每条里。

### 4.4 `dateOf` 里的降级

```typescript
function dateOf(quote: Quote): string | undefined {
  return quote.session_date ?? quote.price_time?.slice(0, 10) ?? undefined;
}
```

股票有"交易日"，外汇和加密货币没有（它们的 `session_date` 是空的），只有"报价时刻"。所以先取 `session_date`，没有就取 `price_time` 的前 10 位（`2026-11-06T15:30:00Z` → `2026-11-06`）。两级降级，都不行就放弃。

---

## 5. `render()`：把数据变成模型能读的文本

```typescript
render({ quotes: found, errors: missing }, { id, room }) {
  const rows = found.map((one) =>
    oneLine(
      Object.entries(one).map(([key, value]) => `${key} ${shown(value)}`).join("; "),
    ),
  );
  const errors = missing.map((one) => `${one.symbol}: no quote (${oneLine(one.message)})`);
  return [...shownOf(rows, roomIn(room, errors), id ? referenceTo(id, "quotes") : undefined), ...errors];
}
```

这段看起来绕，其实逻辑是：

```text
① 每条报价写成一行：  "instrument QQQ; price 612.3; change_percent +1.2; ..."
② 每个失败写成一行：  "XXX: no quote (no such instrument)"
③ 算剩下的空间：      总空间 - 失败行占的
④ 放得下就全给，放不下就截断并注明
```

### 5.1 为什么要有 `room`（空间）

模型读的文本有字符预算（`CALLS.resultChars`，12000 字符）。20 条报价，每条几百字符，很容易超。

`shownOf` 处理的就是这件事：

```typescript
export function shownOf(rows: readonly string[], room: number, rest?: string): string[] {
  if (fitting(rows, room) === rows.length) return [...rows];     // 放得下，全给
  const note = (shown: number) => `(${shown} of ${rows.length} shown${rest ? `; every one is in ${rest}` : ""})`;
  ...
}
```

放不下时不是粗暴截断，而是**明确告诉模型"20 条里只显示了 12 条，完整数据在 e7 里"**。这句话很重要——它避免模型以为自己看全了，然后基于部分数据下结论。

### 5.2 `referenceTo(id, "quotes")` 是什么

它生成 `{"ref":"e7","path":"quotes"}`。意思是"完整数据在 e7 这个记录里，取它的 quotes 字段"。

模型看到这串东西，可以之后用 `evidence` 工具或者计算工具把它取回来。**所以截断不丢数据，只是把数据挪到了模型主动去取的地方。**

---

## 6. `preview`：给人看的那张表

```typescript
preview: [
  hint(z.object({ quotes: z.array(SHOWN) }), {
    list: "quotes",
    fields: ["symbol", ...FIGURES],
    replacesSummary: true,
  }),
],
```

配合 `FIGURES` 的定义：

```typescript
const FIGURES = [
  "price",
  { field: "change_percent", as: "signed" },
  { range: ["day.low", "day.high"], label: "day" },
  { range: ["range_52w.low", "range_52w.high"], label: "52w" },
  { field: "market_cap", label: "cap" },
] as const;
```

**为什么要单独定义一份 preview**：模型读的是文本，人在终端里看的是一张表。两者需求不同：

- 模型需要**完整**（哪怕很长，它要能引用每个数字）
- 人需要**一眼看清**（价格、涨跌、日内区间、52 周区间、市值）

所以 `SHOWN` 是一个比 `QUOTES` 窄得多的 schema（只有 8 个字段），`preview` 用它来画表。

`{ range: ["day.low", "day.high"], label: "day" }` 这个写法是把两个字段合成一列显示，比如 `612.3 – 618.9`。

`replacesSummary: true` 意思是：有了这张表，就不用再写一行摘要了。

---

## 7. 三个容易被忽略的设计

### 7.1 `label` 用的是"人话"，不是 id

```typescript
label: ({ symbols }) => symbols.join(", "),
```

这行显示在终端里那一行开头，比如 `quote QQQ, SPY`。**它不显示标的的内部 id**，显示的是用户认识的代码。

对比一下计算工具的 label 会看到更多细节：那里的 label 会把引用（`e7`）解析成它代表的标的（`QQQ`），保证人看到的是"QQQ"，不是"e7"。这是全系统的一致要求：**人看的界面不出现 id**。

### 7.2 摘要（summary）写的是 headline，不是字段罗列

```typescript
summary: found.map((one) => headline(one.instrument, one.quote)).join("; "),
```

`headline` 生成的是这样一句：

```text
AAPL 342.37 -0.52% (close 2026-11-06)
```

而不是 `price: 342.37; change_percent: -0.52; session_date: 2026-11-06`。

**为什么**：这行要紧显示在终端里，人能扫一眼。字段罗列适合模型读，不适合人看。

注意 `headline` 里那个细节：

```typescript
if (quote.quote_kind === "last_close" && quote.session_date)
  parts.push(message("tool.quoteClose", { date: quote.session_date }));
```

只有"收盘价"这种类型才会加 `(close 日期)`。如果是在盘中的实时价，就不加——因为说"close"是错的。**区分状态，不用同一个模板糊过去。**

### 7.3 `parallelSafe: true` 意味着什么

```typescript
parallelSafe: true,
```

`loop.ts` 里的逻辑是：一步里返回多个工具调用时，连续多个 `parallelSafe` 的会**并行执行**。`quote` 查 20 个标的是一次调用，但如果模型同时调了 `quote` 和 `news`，这两个可以同时跑。

反例是 `ask_user`（要问用户，必须单独跑）。这个标记决定了并发分组，标错了要么浪费等待时间，要么造成并发混乱。

---

## 8. 完整走一遍：查 QQQ 和 SPY

假设模型调用：

```json
{"symbols": ["QQQ", "SPY"]}
```

**第 1 步 引擎校验参数**
`z.object({symbols: z.array(instrument).min(1).max(20)})` 通过。

**第 2 步 `run()`**
`asked = ["QQQ", "SPY"]`，长度 2，走批量分支，调 `quotes.many(["QQQ","SPY"])`。

**第 3 步 数据源返回**
```text
quotes: [{instrument:"QQQ", price:612.3, change_percent:1.2, session_date:"2026-12-05", ...},
         {instrument:"SPY", price:684.1, change_percent:0.8, session_date:"2026-12-05", ...}]
errors: []
```

**第 4 步 `compact()` 瘦身**
每条从二十多个字段裁到十来个，去掉 null，日期加上星期。

**第 5 步 组装 payload 与 provenance**
```text
payload: {quotes: [...], errors: []}
provenance: {source: "长桥", as_of: "2026-12-05", after: [], notes: []}
```

**第 6 步 引擎记录 evidence**
这一整份 payload 存成 `e7`，同时留一份 600 字符的预览。

**第 7 步 `render()` 写文本**
```text
[e7] quote QQQ, SPY (as of 2026-12-05 (Friday); reference its data as {"ref":"e7","path":"<field>"})
source: 长桥
instrument QQQ; quote_kind last_close; price 612.3; change_percent 1.2; ...
instrument SPY; quote_kind last_close; price 684.1; change_percent 0.8; ...
```

**第 8 步 模型读到这段文本**，可以引用 `[e7]`，也可以用 `{"ref":"e7","path":"quotes[0].price"}` 让 `calc` 算点东西。

**第 9 步 人在终端里看到**一行摘要 `QQQ 612.3 +1.20%; SPY 684.1 +0.80%`，外加一张两行的表。

---

## 9. 这套结构在别的工具里也一样

读完 `quote.ts`，其余工具的骨架完全相同，只有两处会变：

| 变化点 | 例子 |
| --- | --- |
| **`run()` 里调什么** | `price_history` 调取 K 线，`statements` 调财报，`macro_series` 调宏观序列 |
| **`render()` 怎么写** | `statements` 会写成表格（用 `table` 字段而不是 `render`），`news` 会写成带日期的列表 |

但以下几条在所有工具里都成立：

1. `payload` 里永远把"成功的数据"和"失败的原因"分开，不做二选一
2. 空值一律删掉，不留给模型猜
3. `provenance` 永远带 `source` 和 `as_of`
4. 文本有预算，超了就截断并指向 evidence
5. `label` 和 `summary` 说人话，不出现内部 id

**记住这五条，任何一个工具文件你都能在五分钟内看懂。**

---

## 10. 一个可以自己验证的小实验

想确认"截断不丢数据"这个说法，可以查 20 个标的（超过预算），然后看返回文本最后那行：

```text
(12 of 20 shown; every one is in {"ref":"e7","path":"quotes"})
```

再让模型用 `calc` 去算 `{"ref":"e7","path":"quotes[-1].price"}`，能算出最后一个标的的价格——说明数据确实还在，只是没写进文本。

这说明整个设计的关键取舍：**上下文里只放模型当下要看的，完整数据留在 evidence 里等它主动取。** 这跟 `budget.ts` 把旧工具结果换成指针是同一个思路。
