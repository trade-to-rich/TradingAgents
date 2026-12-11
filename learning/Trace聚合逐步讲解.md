# Trace 聚合逐步讲解：一次真实请求是怎么被算出来的

> 这份只做一件事：拿一份能跑出来的真实日志，从第一行事件一路走到最后那棵树。
>
> `可观测性实施方案-L1L2.md` 讲「L1 怎么设计、改哪些文件、怎么验收」；这份讲「拿到日志之后，具体哪几个数相加、哪两个时间相减、结果挂到树的哪一层」。前者是方案，后者是逐帧演示。
>
> 全文用的都是会话 `01a25370-0298-7626-95a9-8023b13882b2.jsonl`：46 行日志，提问「用一句话说明当前 QQQ 的趋势」，1 个 run、7 步、7 次工具调用，最后 `14.5s / 14.0 万 token`。复现命令在第 9 节。

---

## 0. 先立一个心智模型

先看 0.0 的推导链（五分钟），再看下面三段：

| 段 | 解决什么 | 小节 |
| --- | --- | --- |
| **先 · 推导链** | 四步看清「为什么是这些维度、这些键、这些字段」——串起后面所有内容 | 0.0 |
| **一 · 为什么监控** | 先定「跑完一次请求要能回答什么」，不然后面算出来的数没有意义 | 0.1 |
| **二 · 需要什么钥匙** | 前六类维度倒推出树要有四个层级，每层各要一个关联键；信封是这些键的载体（第七类结果质量暂不在树上） | 0.2–0.4 |
| **三 · 如何实现** | 埋点侧把运行时事实写成带归属的事件，统计侧把事件重建成可核对的账本 | 0.5 |

三段之后才是逐帧演示（第 1–10 节）：拿一份真实日志，看每个数字具体怎么算出来。envelope 在行业里处于什么位置、怎么传，放到文末「延伸阅读」；主线里只留够用的部分。

#### 0.0 先走一遍推导链：这四把钥匙是怎么被逼出来的

整个第 0 节看着像四五个并列的概念，其实是一条链上的四步——**上一步的问题逼出下一行的答案**。先把这条线看清，后面每一节为什么存在就都知道了。

| 步骤 | 被什么逼出来 | 定下什么 | 落到哪节 |
| --- | --- | --- | --- |
| **1 定问题** | 跑完一次请求，要能回答什么 | 七类维度：结果、结构、时间、token、执行、可信、结果质量（前六类驱动树的四把钥匙） | 0.1 |
| **2 定分组** | 要回答这些问题，得把流水账切成一棵树 | `turn` / `run` / `step` / `call` 四把钥匙 | 0.2、0.4 |
| **3 定字段** | 要按四个键归组，每条事件就得带上归属 | 埋点写「发生了什么」，envelope 补「属于谁」 | 0.3、0.5.2 |
| **4 定算法与缺口** | 每个数得说清从哪来、算不出怎么办 | 求和 / 相减 / 直取权威值；缺口如实标注 | 0.5.3、0.5.4 |

每一步跳过去都会留下一个具体的坑：

- **跳过 1**：不知道该记什么。字段拍脑袋定，最后发现关键问题答不上——比如没记 `setAside`，就永远解释不了总账里多出来的那笔钱。
- **跳过 2**：有一堆事件但拼不出结构。「哪个慢」只能答「这次请求慢」，定位不到具体 step。
- **跳过 3**：归属散在几十处埋点里。子 run id 是派发时才生成的（`t1.quant.1`），埋点执行时根本拿不到，漏一处就串线。
- **跳过 4**：同一个数有五种算法，对不上账也不知道该信哪个——这是「数据可信」维度落不了地的直接原因。

一句话：**结构体不是设计的起点，是这四步的终点**。下面 0.1–0.5 就是这四步的展开——`usage` 的五个字段、`envelope` 的七个字段，每个都能回答「当初是为了让哪个问题可答」。

### 0.1 先想清楚：要监控哪些维度

别从字段开始，从「跑完一次请求，我要能回答什么」开始。L1 的定位是**单次任务的离线回溯**（tracing），不是在线监控。一次请求结束之后，该能回答下面七类问题：

| 维度 | 要回答的问题 | 看哪些量 | 落在树的哪一层 |
| --- | --- | --- | --- |
| **1 结果与总量** | 这轮正常吗？总共花了多久、多少 token？ | 结局状态（`completed` / `capped` / `failed` / `cancelled`）、整轮 `durationMs`、总 `usage`、问题文本 | 根节点 |
| **2 执行结构** | 谁在做？谁派了谁？哪一步派了子 agent？ | run 层级与父子关系、step 数、`run_agent` 的派发位置 | run / step 节点 |
| **3 时间分布** | 14.5s 花在哪？哪一步、哪次调用最慢？ | 每个 run 的耗时、每次工具调用的耗时、并行还是串行 | 节点与调用的 `durationMs` |
| **4 用量分布** | 14 万 token 花在哪？为什么会越来越贵？ | 每步、每 run 的 input / output / reasoning / cacheRead，以及 `setAside` | 节点 `usage` |
| **5 具体执行** | 到底调了哪些工具？哪里失败、重试了几次？ | 工具名与参数标签、结果字符数、`failed` / `open`、`capped` 与 cap 原因 | 调用记录与 badge |
| **6 数据可信** | 这棵树本身能信吗？哪些数是推出来的？ | 缺失的终止事件、推断项、`incomplete`、逐条求和与权威总账的差额 | 树外附注 |
| **7 结果质量**（L1 未覆盖） | 答案引用的数据真不真、新不新？判断兑现了吗？ | evidence 条目、`asOf` / `stale`、决策与结算记录 | 目前**不在树里**，散落在 `.jsonl` |

前五个维度看「这次请求发生了什么」，第六个看「这份诊断本身有多可靠」，第七个看「**这次请求产出的结果靠不靠谱**」——前六个全是过程维度，只有第七个关心输出。

**为什么第七个要单列，还要标"未覆盖"**：这棵树能告诉你「step 4 调了 `quote`、花了 1.4 秒」，却答不了「拿回来的数据是三天前的、报告当最新的用了」。后者才是金融 agent 真正会出事的地方。而素材你其实已经有，只是没接进 trace：

| 已有素材 | 代码位置 | 当前状态 |
| --- | --- | --- |
| evidence 记录（`e1`…） | `evidence-store.ts:197` | 落在 `.jsonl`，trace 明确跳过 |
| 引用 `asOf` | `citations.ts:23` | 能标「数据是哪一时刻的」，未进树 |
| 数据源 `stale` 字段 | `longbridge/provider.ts:145` | 目前恒为 `null`，没真正填 |
| 决策与结算 | `memory.ts:234,315` 的 `decisions.jsonl` | 有闭环，但不和某次请求关联 |

补法很轻：让 evidence 事件也带 `turn/run/step`，trace 挂到对应 step 下，就能看到「这一步产出哪几条证据、带不带 asOf」。不依赖规模，纯粹把已有数据接进来——这是七个维度里唯一现在就该补的。

**明确不做的维度**：跨请求的 p50/p90、capped 率、每成功任务成本、趋势图、按 agent / 问题类型的成本归因，以及 SLO 与告警。这些要有足够的在线请求量才有意义，属于 L3 指标层和 L4 在线监控，当前不做（见 `可观测性实施方案-L1L2.md` 第六节）。**要认清代价**：现在只能一次看一棵树，无法回答「最近一周是不是在变慢 / 变贵」；这不是做不做的问题，是有没有数据喂的问题。

### 0.2 再想清楚：这些维度需要哪些钥匙

日志是**流水账**：引擎按顺序往下写，一行一个事件，不写「谁属于谁」。trace 是**账本**：把流水账按几个键重新分组，算出每组的耗时与用量，再拼成一棵树。

引擎侧一行代码都不用改。请求结束时日志已经写完了，`trace` 命令不发起任何请求、不进模型上下文、不影响会话恢复，它只是读文件。这就是「纯读侧、零侵入」的实际含义。

上面的维度决定了树要有四个层级，每个层级都得有一把能把事件归进去的键：

| 键 | 管什么 | 用到哪些事件 | 服务哪些维度 |
| --- | --- | --- | --- |
| `turn` | 一个会话里的多轮提问，一轮一棵树 | `turn.started` / `turn.completed` | 1、6（权威总账） |
| `run` + `parent` | 主 agent 与子 agent 的父子层级 | `agent.started` / `agent.completed` | 2、3、4 |
| `model.step.completed` | 在每个 run 里切出「步」，也是 token 的唯一来源 | 它本身，外加其后的 `tool.called` | 2、4 |
| `call` | 把工具调用的头和尾配成一次 | `tool.called` / `tool.completed` / `tool.failed` | 3、5 |

![前六类过程维度决定四把钥匙](trace-walk-dimensions.svg)

把维度、钥匙、结论串起来看，都是同一份日志里的问题：

| 想回答 | 得先有 |
| --- | --- |
| 「14.5s 主要花在取数上」 | `call` 配对出每次调用耗时，再用 `step` 锚点定位是哪一步 |
| 「14 万 token 主要是重复携带历史」 | `model.step.completed` 切出 7 步、逐条读 usage，再按 `run` 归组 |
| 「`calc` 参数写错、重试了两次」 | `call` 给出两次 `failed`，`step` 说明它们分处第 3、4、5 步 |

所以不是「日志里恰好有这四把钥匙，顺便拿来用」，而是**前六类维度要求树有四个层级，四个层级各需要一个关联键**。少一把，对应那类问题就答不上来；维度 6 不靠新键，靠对账和 `incomplete` 标注；维度 7 连树外都还没有位置，是下一步要接的。

![46 行事件经五遍扫描聚合成一棵树](trace-walk-overview.svg)

### 0.3 载体：信封是什么

一行日志不是裸事件，而是**一个信封（envelope）包着一个事件**：信封是贴在外面的元信息（第几封、何时、属于哪轮哪次运行），事件才是信纸内容。引擎发裸事件，信封由 `envelope()` 一处统一补（`engine.ts:298`）：

```typescript
const envelope = (event, run?, parent?) => ({
  v: 1, seq: this.seq++, ts: ..., session, turn,
  ...(run ? { run } : {}), ...(parent ? { parent } : {}),
  event,
});
```

`envelopeFields`（`events.ts:267-283`）就是这几个字段，聚合各取所需：

| 字段 | 聚合里干什么 |
| --- | --- |
| `v` | 协议版本，解析时校验 |
| `seq` | **顺序权威**，同毫秒也不乱，跳号能发现丢包 |
| `ts` | 墙钟耗时的来源 |
| `session` | 指向 `.jsonl`，不进树 |
| `turn` | 分桶，决定有几棵树 |
| `run` / `parent` | 归属哪次运行 / 挂到哪个父 run（可缺省） |

三个出口的区别只在带不带 `run/parent`：`emitTurn` 都不带、`emitRun` 只带 run、`emitFor` 两个都带——所以 `usage.updated` 没 `run`，后面三遍扫描直接跳过它（设计动机见 0.5.2 决策 3）。读回时 `parseEnvelope()` 先宽松校验、未知事件跳过，再严格校验事件体（见 0.5.2 决策 4）；落盘形态见 11.3。

![信封解剖：七个元信息字段加一个事件体](trace-walk-envelope-anatomy.svg)

**别看错**：`call` 在**事件体**里，不在信封上。四把钥匙三把在信封、一把在事件体。

### 0.4 四个层级分别对应什么

把「树有四个层级」对回运行时的东西，先纠正一处：

> **`turn` 不是一整个会话，是会话里的一次提问。** 一整个会话是 `session`（一个 `.jsonl` 文件），用户在里面可以连着问好几轮，引擎每次 `ask()` 就 `++this.turns` 生成 `t1`、`t2`、`t3`…（`engine.ts:280`）。`buildTrace()` 返回的是 `TraceTree[]`，**一轮一棵树**，不是一会话一棵树。
>
> 两份真实日志可以对照：验收用的 `01a25362-4379-…` 是 5 轮、13 个 run、360 次调用，trace 会输出 5 棵树；`01a25370-5338-…`（「分析 QQQ 走势」）只有 1 轮、3 个 run，里面能看到 `t1.main` 派出 `t1.macro.1` 和 `t1.quant.2`。

| 层级 | 一次是什么 | 钥匙在哪 | 本例基数 | 树上的形态 |
| --- | --- | --- | --- | --- |
| `session` | 一整个会话，一个 `.jsonl` 文件 | 信封 `session` | 1 个文件 | **不进树** |
| `turn` | 一次提问 / 一次 `ask()` | 信封 `turn` | 本例 1（`t1`）；5 轮日志 5 | 根节点 `t1` |
| `run` | 一次 agent 运行：一个独立主循环、一份独立 `messages` | 信封 `run` + `parent` | 本例 1（`t1.main`）；5 轮日志 13 | `run` 节点 |
| `step` | 一次模型请求 + 它提出的工具调用 | 事件 `model.step.completed` | 7（0–6） | `step` 节点 |
| `call` | 一次工具调用，头尾是两条事件 | 事件体 `event.call` | 7 | `TraceCall` 叶子 |

逐条对着你的理解说：

- **`run + parent` = 一次运行** —— 基本对，但更精确：`run` 才是「一次运行」，`parent` 不是层级而是**关系指针**，用来把这次运行挂到父运行下。`t1.macro.1` 是一次运行，`parent: "t1.main"` 只说明它是主 agent 派出去的。当前引擎只有两级，`parent` 恒为 `<turn>.main`。
- **`step` = 单次 step 循环** —— 对，但要记住它同时是「一次模型请求」。`for (let step = 0; ; step++)` 每转一圈先请求模型，再执行模型提的工具调用；`model.step.completed` 是这次模型请求结束的标志，token 的 `usage` 就记在它上面。所以 trace 拿它当**分段锚点**，而不是拿它当一段时间。
- **`call` = 单次工具调用** —— 对。`tool.called` 是头、`tool.completed` / `tool.failed` 是尾，靠 `event.call` 配成一次；两个工具并行发起时，就靠这个键不串线。

嵌套关系是：`session 1 → turn 1..N → run 1..N → step 0..N → call 0..N`。前三层靠信封字段，后两层靠事件体里的锚点和 id。

![从会话到工具调用的五个层级与四把钥匙](trace-walk-four-levels.svg)

一句话总览：**统计是逐条 `usage` 求和与 `ts` 相减；汇总是用这四把钥匙把结果挂到树的不同层级，最后拿 `turn.completed` 的总账核对有没有漏算。**

#### 0.4.1 每个 id 什么时候赋值、什么时候"更新"

0.2 说了每个键管什么，这里补一个更容易卡住的点：`turn` 唯一所以好理解，但 `run` / `call` / `step` 都不唯一——那它们是不是"一个字段被反复改"？**不是。四个 id 里没有一个是被更新的，只有"创建时赋一次值"；每条事件现贴一个当时生效的标签，不存在"把上一张单子的 run 从 `t1.main` 改成 `t1.quant.1`"。**

**① `turn` 和主 `run`：在 `ask()` 开头各算一次**（`engine.ts:280-281`）

```typescript
const turn = `t${++this.turns}`;   // this.turns 从 0 开始，这里变 1 → "t1"
const run  = `${turn}.main`;       // → "t1.main"
```

两个 `const`，本轮再也不碰。真实日志前三条印证（同一个 `t1`，从 `agent.started` 起带上 `t1.main`）：

```text
seq=0  turn=t1  run=-         type=session.started
seq=1  turn=t1  run=-         type=turn.started
seq=2  turn=t1  run=t1.main   type=agent.started
```

seq=0/1 没有 run，不是被清空，是从没写进去——`emitTurn` 调 `envelope(event)` 只传第一个参数（`engine.ts:312`），`run`/`parent` 是 `undefined`，`engine.ts:304-305` 的 `...(run ? { run } : {})` 就不放进这个 key。

**⚠️ 别把「值定下来」和「值写进日志」当成一回事。** 这是最容易把自己绕晕的地方：

- ① 说的是**值定下来**：`const turn = "t1"` 只发生一次，`t1` 这个字符串本轮不再变；
- ② 说的是**把值搬到每条事件上**：每发一条事件就调一次 `envelope()`，把那个已经定好的 `t1` 写进这一条的信封——写很多次。

所以"ask 开头赋值"和"envelope 统一贴"不矛盾：**envelope 不决定 turn/run 是什么，它只负责把定好的值搬到每条事件上**。前者定"是什么"，后者做"每条都带上"。少了这句桥接，两句话看起来就像在打架。

**② 四个值怎么进信封：`envelope()` 每调一次现拼一个对象**（`engine.ts:298-307`；0.3 列过字段用途，这里补的是逐行的赋值时机）

```typescript
const envelope = (event, run?, parent?) => ({
  v: EVENT_SCHEMA_VERSION,
  seq: this.seq++,                       // ← 每次调用 +1
  ts: (this.options.now?.() ?? new Date()).toISOString(),  // ← 每次现取
  session: this.session,
  turn,                                  // ← 闭包里的 t1，本轮恒定
  ...(run ? { run } : {}),                // ← 这次传了才有
  ...(parent ? { parent } : {}),
  event,
});
```

每发一条事件调一次、建一个对象。`turn` 是闭包变量（本轮恒定），`seq`/`ts` 每次现取，`run`/`parent` 看这次谁调的。

**③ `call`：模型给的，引擎不生成**（`ai-sdk.ts:222` → `loop.ts:568`）

```typescript
// ai-sdk.ts:222 —— 从服务商的流里读
yield { type: "tool-call", callId: part.toolCallId, name: part.toolName, args: part.input };

// loop.ts:568 —— 埋点时原样抄进事件体
deps.emit({ type: "tool.called", call: call.callId, name: call.name, ... });
```

真实日志四条，头尾 callId 完全一致，靠它配对（74/75 是同批并行调用，交错出现但不串线）：

```text
seq=74  run=t1.main  call=call_00_2hK0QlsPaTZt37AMSnhO2367  tool.called
seq=75  run=t1.main  call=call_01_jzdvbpfMwDJsIQgmWbwi6905  tool.called
seq=76  run=t1.main  call=call_00_2hK0QlsPaTZt37AMSnhO2367  tool.completed   ← 和 74 配
seq=77  run=t1.main  call=call_01_jzdvbpfMwDJsIQgmWbwi6905  tool.completed   ← 和 75 配
```

**④ 子 `run`：每次派发创建一个新变量，绑进闭包**（`delegation.ts:258-301`）

```typescript
const run = `${this.options.turn}.${agentFile.name}.${++this.started}`;  // → "t1.quant.1"
emit(run, main, { type: "agent.started", ... });
runAgent(child, ..., {
  emit: (event) => { if (!this.closed) emit(run, main, event); },  // ← 闭包捕获
});
```

每派一次子 agent 就有一个新的 `const run` 和新的 `emit` 闭包。子 agent 内部所有事件贴同一个值——它自己内部固定，只是和别的子 agent 不同。本例没有子 agent，5 轮那份日志才有。

**⑤ `step`：运行时根本没有，trace 读日志时现数**（`trace.ts:199-203`）

```typescript
if (event.type === "model.step.completed") {
  const given = (event as { step?: number }).step;   // L2 才有，L1 日志里是 undefined
  const index = given ?? steps.get(run.id)?.size ?? 0;
  //                    ↑ 这个 run 已经见过几个 step，就是第几个
  if (given === undefined) infers++;
  const node = stepOf(run, index, envelope);
}
```

日志里没有 step 字段。扫到第一个 `model.step.completed`，`size` 是 `undefined` → index=0 → step 0；第二个 size=1 → step 1。所以 step 没有"赋值时刻"——它是读侧派生的，只在 trace 内存里存在。这就是第 8 节 `incomplete` 里"step 边界靠推断"的由来。

**汇总：每个值到底什么时候定**

| 值 | 定的时刻 | 代码位置 | 日志证据 |
| --- | --- | --- | --- |
| `turn="t1"` | `ask()` 开头一次 | `engine.ts:280` | seq 0–77 全是 t1 |
| `run="t1.main"` | `ask()` 开头一次 | `engine.ts:281` | seq 2 起出现 |
| 子 `run="t1.quant.1"` | 每次派发一次 | `delegation.ts:258` | 本例无，5 轮日志有 |
| `call=call_00_…` | 模型返回工具调用时 | `ai-sdk.ts:222` | seq 74/76 同值配对 |
| `step=0,1,2…` | trace 读日志时现数 | `trace.ts:201` | 日志里没这个字段 |

**没有一个是"被更新"的**：前四个各自创建时定死、之后每条事件现贴；第五个压根不在运行时。

### 0.5 如何实现：埋点与统计

#### 0.5.1 四层埋点清单：每层记什么、在哪记

推导完设计，先看已经落地的埋点长什么样。四层各埋各的，字段不重复：

| 层级 | 关键事件 | 埋点位置 | 关联键 | 统计侧拿它算什么 |
| --- | --- | --- | --- | --- |
| `turn` | `turn.started` / `turn.completed` / `usage.updated` | `engine.ts:397`、`engine.ts:590/600/620`、`engine.ts:355/384` | 信封 `turn` | 权威 `durationMs` 与总 `usage`，作对账基准 |
| `run` | `agent.started` / `agent.completed` / `agent.capped` / `agent.failed` | 主 `engine.ts:398,589,599,609/616`；子 `delegation.ts:261` | 信封 `run` + `parent` | 每个 run 的墙钟耗时、终止状态、父子归属 |
| `step` | `model.step.completed` | `loop.ts:313` | 事件序列 `seq` | 切出 7 步；逐条累加 `usage`（含 `setAside`） |
| `call` | `tool.called` / `tool.completed` / `tool.failed` | `loop.ts:567`、`loop.ts:606`、`loop.ts:597` | 事件体 `event.call` | 配对头尾算耗时，记结果字符数与失败原因 |

四个容易漏看的点：

- **turn 层不挂 `run`**：`usage.updated` 由 `emitFor()` 在 `engine.ts:355` 补发，却走 `emitTurn`，只有 `turn` 没有 `run`。它是「整轮累计」，拆不到具体 run——这正是 L1 自己逐条求和、只拿它对账的原因。
- **主 run 与子 run 的 `agent.started` 不在一处**：主 run 在 `engine.ts:398`，子 run 在 `delegation.ts:261`，后者多带一个 `call` 字段，标明「是哪一步的哪个工具调用派出的」。trace 重挂子 run 就靠它。
- **`setAside` 是放弃的重试**：钱花了但不算成功的一步，记在 `model.step.completed.setAside` 里，`engine.ts:354` 也把它计进总账。
- **call 层三种结局要分清**：`completed` 成功，`failed` 执行失败，`capped` 在 run 层表示触顶没跑——「没跑」不算「失败」。

前面 0.1–0.4 讲的是「看什么、用什么键」。这一节讲「具体怎么落地」：先看清单，再讲取舍。

#### 0.5.2 埋点侧：引擎发事件时的四个决策

![埋点侧四个设计决策](trace-walk-instrumentation-design.svg)

**决策 1：定协议，不让消费者读内部对象。** `events.ts:3-19` 的注释把动机写死了：界面、脚本、测试是三个完全不同的消费者，看的是同一次运行；各自读引擎内部状态，引擎一改内部结构三处全崩。定一层事件协议，内部随便改，只要事件形状不变。**埋点不是在记日志，是在维护一个对外契约。**

**决策 2：裸事件 + 统一信封（关注点分离）。** 埋点只写「发生了什么」：

```typescript
// loop.ts:566 —— 只有事件自己的字段
deps.emit({ type: "tool.called", call: call.callId, name: call.name, args, label, kind });
```

`turn` / `run` / `parent` / `seq` / `ts` 由 `envelope()`（`engine.ts:298`）一处贴。**归属信息不散落在几十个埋点里**——否则每个埋点都要记「我是哪轮哪次运行发的」，漏一个就串线。

**决策 3：四条出口按归属分流。** `emitTurn` 轮次级、`emitRun` 主 agent、`emitFor(run,parent)` 子 agent、`emitAside` 只算钱不产生 run 事件。最后这条最能说明设计态度（`engine.ts:377-381`）：压缩摘要、写教训也花钱，但不是「主 agent 的一步」，硬塞进 run 会污染步数和历史估算。**宁可多一个出口，也不让事件语义含糊。**

**决策 4：忽略未知，而不是报错。** `v` 只在破坏性改动时变（删字段、改含义、改枚举）；加字段、加新事件类型都不算破坏，因为客户端被要求忽略不认识的。`parseEnvelope()` 落地成两层校验（`events.ts:310`）：loose 校验信封 + `type`，未知类型返回 `null` 跳过；认识的才严格校验事件体。**老日志必须永远可读。**

还有一条隐含原则：**事件是事实，不是命令**。`deps.emit` 给人看，不进 `messages`、不影响模型上下文，埋点失败也不该让主流程崩——它是旁路信号。

#### 0.5.3 统计侧：读日志时的四个决策

![统计侧四个设计决策](trace-walk-aggregation-design.svg)

**决策 1：纯读侧，零侵入。** 日志在请求结束时已经写完，trace 只是重新读一遍；不发请求、不改引擎、不进上下文。好处是**可反复重算、可给老日志补算、算错了改代码重跑**，不会污染正在跑的任务。代价是只能事后看——对离线诊断完全可接受。

**决策 2：分遍扫描，每遍只认一种键。** 不写成一个大而全的循环，而是 `buildOne()` 里五遍各管一件事：

```text
第 0 遍  seq 排序         → 统一顺序
第 1 遍  turn 分桶        → 一轮一棵树
第 2 遍  run + parent     → 建 run 节点
第 3 遍  call             → 配对工具起止
第 4 遍  step 锚点 + call → 切步、重挂工具与子 run
第 5 遍  终止事件         → 状态、权威值、对账
```

**每个关联键单独解决一类归属问题**。任何一遍出问题只看那一遍；想加新维度插一遍就行，不动其余——把复杂关联拆成可验证的小步骤。

**决策 3：数据最小化，只有三种算法。**

```typescript
// 求和：add() —— 只有 usage 用
const out = { inputTokens: total.inputTokens + step.inputTokens, ... };
// 相减：wallMs() —— 只有耗时用
return Math.max(0, Date.parse(to) - Date.parse(from));
// 直取：权威值不自己算
root.usage = event.usage;  root.durationMs = event.durationMs;
```

**数值来源越少，可信度越容易审计。** 一棵树上几十个数字只有这三种出处。看到任何一个数都能立刻回答「它是加出来的、减出来的、还是抄权威值的」——这正是 0.1 第六维度「数据可信」能落地的前提。第七维度「结果质量」也依赖这一点：只有先把诊断数据本身算清楚，才有资格拿它去核对证据的可信度。

**决策 4：缺口如实标注，不假装完整。**

```typescript
if (given === undefined) incomplete.push(`工具 ${event.call} 的耗时由墙钟 ts 推断（无 durationMs）`);
```

`summarize()`（`trace.ts:303`）把同类提示压成一条计数，免得 8 条「墙钟推断」刷掉真正的异常。**宁可承认不知道，也不要给出看似完整的错误答案**；L2 补了字段，提示自然消失，升级路径也清晰。

#### 0.5.4 两侧合起来：一条主线

八个决策围着同一个目标——**让一次不确定的推理过程，产出可核对的确定记录**：

```text
埋点侧：运行时事实 → 标准化成事件（协议隔离、归属集中、语义分流、前向兼容）
统计侧：事件 → 重建成可核对的账本（只读、分遍、三种算法、缺口自曝）
```

**分界线在「日志落盘」**：线左边是引擎的责任（发什么、带什么字段），线右边是读侧的责任（怎么拼、怎么算）。这条线画对了，两边就能各自演化——L2 只改左边加两个字段，trace 只读右边就自动兼容老日志。

换一个项目要设计过程可观测，按这个顺序问自己四个问题：

| 问题 | 对应决策 |
| --- | --- |
| 谁消费？ | 定协议，别让消费者读内部对象 |
| 归属谁？ | 统一封装归属信息，埋点处不重复写 |
| 算什么？ | 数值来源收敛到最少几种算法，能直取就别推算 |
| 缺什么？ | 推断和缺失必须可见，别假装完整 |

这四个问题答完，埋点和统计的设计基本就定了，剩下的是工程量。要说明的是：这些思想在代码注释里写得比多数项目清楚（`events.ts:3-19`、`engine.ts:294-297,377-381`、`trace.ts:303`），这一节是把它们提炼出来、配上四层框架重新组织。

---

## 1. 输入：46 行长什么样

46 行里只有 39 行是事件信封，另外 7 行是 `session` / `turn` / `evidence` 三种落盘记录，`parseEnvelope()` 会把它们跳过。文本增量（`model.text.delta` / `model.reasoning.delta`）占 6 行，给界面显示打字效果，对结构统计没用；真正参与聚合的是下面这些：

| 事件 | 条数 | 聚合里干什么 |
| --- | --- | --- |
| `model.step.completed` | 7 | **token 的唯一来源**，也是切 step 的锚点 |
| `usage.updated` | 7 | 界面实时累计，聚合里**故意不读** |
| `tool.called` | 7 | 调用起点 |
| `tool.completed` / `tool.failed` | 5 / 2 | 调用终点与结局 |
| `turn.started` / `turn.completed` | 1 / 1 | 问题文本、权威总账 |
| `agent.started` / `agent.completed` | 1 / 1 | run 节点的起止 |
| `session.started` | 1 | 会话级，不进树 |

一行日志长这样（`seq=74` 那条，展开后的信封）：

```json
{"v":1,"seq":74,"ts":"2026-12-08T02:16:20.730Z",
 "session":"01a25370-0298-7626-95a9-8023b13882b2","turn":"t1","run":"t1.main",
 "event":{"type":"tool.called","call":"call_00_2hK0QlsPaTZt37AMSnhO2367",
          "name":"quote","args":{"symbols":["QQQ"]},"label":"QQQ","kind":"data"}}
```

![信封原文与四把钥匙](trace-walk-envelope.svg)

七个信封字段逐字段的用途见 0.3。这里只强调一句：**`seq` 才是顺序的权威**，因为同一毫秒能发好几个事件（下面 `seq=74` 和 `75` 的 `ts` 就完全相同），按时间排会乱；`ts` 只用来算耗时。

### 读盘代码

`readEnvelopes()`（`src/observe/trace.ts:344`）把每行还原成信封，再过 `parseEnvelope()`：认识的事件严格校验，不认识的跳过。所以老版本日志、以后新增的事件类型，都不会让聚合崩掉。

```typescript
const values = await readLog(path);
for (const value of values) {
  if (!isRecord(value)) continue;
  const raw = value.kind === "event" ? value.envelope : value;
  const parsed = parseEnvelope(raw);
  if (parsed.ok && parsed.value) out.push(parsed.value);
}
```

**一个反直觉但很关键的设计**：日志里现成就有 `usage.updated` 累计值，L1 却不用。原因是 `emitFor` 发它时走的是 `queue.push(envelope({ type: "usage.updated", ... }))`，**没有带 `run`**，只有 `turn`。它进得了分桶，但后面三遍扫描开头都有 `if (!envelope.run) continue`，全被跳过。

累计值只有「整轮总数」一个数，拆不到 run 和 step。L1 选择自己逐条 `model.step.completed` 求和 —— 既能拆层级，又能反过来拿累计值做核对。

---

## 2. 第 1 遍：分桶与建 root

`buildTrace()`（`trace.ts:66`）用 `turn` 做 Map 分桶；`buildOne()` 拿到这一轮的事件后，第一件事是排序：

```typescript
const events = [...list].sort((a, b) => a.seq - b.seq);
const questionEvent = events.find((e) => e.event.type === "turn.started");
const question = questionEvent?.event.type === "turn.started" ? questionEvent.event.question : "";
const root: TraceNode = {
  id: turn, kind: "turn",
  seq: first?.seq ?? 0, startedAt: first?.ts ?? "",
  children: [], calls: [],
};
```

本例得到：

```text
turn = "t1"
question = "用一句话说明当前 QQQ 的趋势"
root.seq = 1        （turn.started 的 seq）
root.startedAt = "2026-12-08T02:16:19.359Z"
```

一个会话日志里可能有多轮，`byTurn` 会按每轮首事件的 `seq` 排序，返回 `TraceTree[]`。没有 `turn` 字段的会话级事件（`session.started`）压根不进树。

---

## 3. 第 2 遍：按 run 建树

`runOf()`（`trace.ts:98`）扫描 `agent.started` 建 run 节点，用信封的 `parent` 挂父子：

```typescript
const runOf = (id, parent, envelope) => {
  const existing = runs.get(id);
  if (existing) return existing;
  const node = { id, kind: "run", ...(parent ? { parent } : {}),
                 seq: envelope.seq, startedAt: envelope.ts, children: [], calls: [] };
  runs.set(id, node);
  const holder = parent ? runs.get(parent) : undefined;
  (holder ?? root).children.push(node);
  if (parent && !holder) incomplete.push(`run ${id} 的 parent ${parent} 没有对应节点，挂到轮次根`);
  return node;
};
```

`seq=2` 的 `agent.started` 带着 `run: "t1.main"`、`agent: "main"`、`tier: "deep"`、`model: "deepseek-flash"`，没有 `parent`，所以直接挂到 root。代码里 `node.label = envelope.event.label ?? envelope.event.agent`，本例没有 `label`，标签就取 `agent` 兜底，于是树上显示 `t1.main (main)`。没派子 agent，树到这里只有两层：

```text
t1
└─ t1.main (main)
```

孤儿节点（找不到 `parent` 对应节点）不猜也不丢：挂到轮次根并在 `incomplete` 记一条。真派了子 agent 时，还有第三遍小扫描（`trace.ts:229`）：`agent.started.call` 相等的 `run_agent` 调用，会把子 run 从父 run 的 `children` 里摘出来，重挂到**那次调用所在的 step** 下面，于是树上能直接看出「step 1 派了 macro 和 quant」。

#### 3.1 为什么要重挂：两个视角看同一件事

这里最容易被绕晕，因为两句话听着像打架：

- 「子 run 内部有自己的 step」—— 说的是**运行时**：子 run 是一台完整的机器，它自己也要跑 step 0、step 1、step 2。
- 「子 run 挂在 step 下面」—— 说的是 **trace 树上的展示位置**：它被画在发起它的那一步下面。

两个都对，问的不是同一个问题。前者问「它内部有什么」，后者问「它是谁、在什么时候派出来的」。

为什么不照搬运行时的 `parent` 结构？照搬只能得到：

```text
t1.main
├─ t1.macro.1
└─ t1.quant.2
```

这只回答了「谁派的」，丢掉了排查时最想看的情报：**主 agent 在第几步决定找外援？当时它已经拿到了什么数据？和哪些工具调用同批？** 决策时序恰恰藏着性能与判断是否合理的关键。重挂之后，树上直接显示「step 0 取行情 → step 1 看指标并派出 macro / quant → step 2 拿报告作答」，一眼就能看出它是有了依据才派人。

**信息一点没丢**：`parent` 在 `runOf()` 建节点时就写进了 `TraceNode`（`trace.ts:105`），重挂只改 `children` 里的展示位置，不删归属字段。你既知道 macro 是 main 派的，又额外知道它在 step 1 派的。

![照搬运行时结构与 trace 重排后的对比](trace-walk-two-views.svg)

类比：**组织架构图**告诉你谁归谁管（parent），**项目时间线**告诉你事情什么时候发生（step）。同一批对象，两张图回答不同问题。trace 选后者当主视图，因为后者才回答得了「为什么这个时候找外援」。

---

## 4. 第 3 遍：按 `call` 配对工具起止

`tool.called` 时建一个 `TraceCall`，`status: "open"`，记下 `startedAt`，存进 `calls: Map<call, TraceCall>`，同时先挂到 `run.calls`。等结束事件出现，用 `event.call` 取回**同一个对象**补字段（`trace.ts:132-164`）：

```typescript
if (event.type === "tool.called") {
  const item = { call: event.call, name: event.name, status: "open",
                 seq: envelope.seq, startedAt: envelope.ts, /* label / kind */ };
  calls.set(event.call, item);
  ownerOf.set(event.call, run);
  run.calls.push(item);
}
// …
const item = calls.get(event.call);
item.status = event.type === "tool.failed" ? "failed" : "ok";
item.endedAt = envelope.ts;
const given = event.durationMs;                       // L2 才有
const elapsed = given ?? wallMs(item.startedAt, envelope.ts);
if (elapsed !== undefined) item.durationMs = elapsed;
if (event.type === "tool.completed") item.chars = event.chars;
```

`wallMs()` 就是 `Date.parse(to) - Date.parse(from)`（`trace.ts:335`）。本例的日志还没有 `durationMs`，所以 7 次调用的耗时全部是这么减出来的：

![按 call 配对两条并行调用](trace-walk-call-pairing.svg)

| step | 工具 | 起点 seq | 终点 seq | ts 差 | 结果 |
| --- | --- | --- | --- | --- | --- |
| 0 | quote | 74 | 76 | **1400ms** | ok，452 字符 |
| 0 | price_history | 75 | 77 | **1569ms** | ok，9984 字符 |
| 1 | indicators | 178 | 179 | 6ms | ok，2563 字符 |
| 2 | indicators | 272 | 273 | 2ms | ok，2030 字符 |
| 3 | calc | 344 | 345 | 1ms | **failed** |
| 4 | calc | 348 | 349 | 1ms | **failed** |
| 5 | calc | 432 | 433 | 2ms | ok，329 字符 |

两个最容易看漏的点：

- `quote` 和 `price_history` 的起点 `ts` 完全相同（都是 `20.730`），是并行的。没有 `call`，`22.130` 和 `22.299` 该算给谁无法确定。
- 两次 `calc` 失败不是聚合器坏了，是模型参数没写对、重试到第三次才成功。树把「同一件事试了 3 次」直接摆出来了。

如果某个调用只有 `tool.called` 没有结束事件（被拦截、轮次中断），循环结束后会标 `open` 并写进 `incomplete`，不会悄悄当成成功。

---

## 5. 第 4 遍：切 step，再把工具挪进去

这一步最容易误解，先把话说在前面：**step 不是「模型思考的时间段」，而是「一次模型请求 + 它提出的工具调用」这个分组**。`model.step.completed` 是分组锚点，锚点之后出现的 `tool.called` 归它，直到下一个锚点。

代码（`trace.ts:195-225`）：

```typescript
if (event.type === "model.step.completed") {
  const index = event.step ?? steps.get(run.id)?.size ?? 0;   // 老日志靠「第几个」推断
  const node = stepOf(run, index, envelope);
  node.usage = add(node.usage, event.usage);
  if (event.setAside) node.usage = add(node.usage, event.setAside);
  run.usage = add(run.usage, event.usage);
  if (event.setAside) run.usage = add(run.usage, event.setAside);
  current.set(run.id, node);
}
// …
if (event.type === "tool.called") {
  const target = event.step !== undefined ? stepOf(run, event.step, envelope)
                                          : current.get(run.id);
  const at = run.calls.indexOf(item);
  if (at >= 0) run.calls.splice(at, 1);
  target.calls.push(item);
  ownerOf.set(item.call, target);
}
```

`current` 是每个 run 的「当前 step」指针。工具先挂 `run.calls`，再用 `splice` 摘下来 `push` 进 `step.calls`，`ownerOf` 同步更新（后面挂子 agent 要用）。

![step 锚点、current 指针与工具重挂](trace-walk-step-anchor.svg)

本例 7 个锚点（`seq` = 72、176、270、342、346、430、1115）切出 7 个 step。因为老日志没有 `step` 字段，`index` 是按「第几个 `model.step.completed`」推断的 —— 这就是 `incomplete` 里那条提示的来源。step 6 没有工具调用，那是生成最终答案的一步。

代码分成两遍扫描不是绕弯子：第 3 遍要先把所有 `calls` 建立起来并和结束事件配对（结束事件在后面），第 4 遍才能统一决定归属；这样 L2 的 `step` 字段一旦出现，也能直接覆盖推断结果。

---

## 6. 第 5 遍：求和、权威值、对账

### 6.1 `add()` 求和

`add()`（`trace.ts:323`）在每个锚点被调用两次：一次加到 `node.usage`，一次加到 `run.usage`；有 `setAside` 就再加一次（压缩掉的旧上下文用量也计进账，跟 `emitFor` 的计费总账口径一致）。

```typescript
function add(total: Usage | undefined, step: Usage): Usage {
  const out = { inputTokens: (total?.inputTokens ?? 0) + step.inputTokens,
                outputTokens: (total?.outputTokens ?? 0) + step.outputTokens };
  for (const key of ["reasoningTokens", "cacheReadTokens", "cacheWriteTokens"]) {
    const value = (total?.[key] ?? 0) + (step[key] ?? 0);
    if (value) out[key] = value;
  }
  return out;
}
```

七条 `model.step.completed` 的 `usage` 原文与合计：

| step | input | output | 合计 |
| --- | --- | --- | --- |
| 0 | 13036 | 156 | 13192 |
| 1 | 18793 | 224 | 19017 |
| 2 | 20081 | 205 | 20286 |
| 3 | 21148 | 170 | 21318 |
| 4 | 21352 | 147 | 21499 |
| 5 | 21522 | 227 | 21749 |
| 6 | 21907 | 682 | 22589 |
| **求和** | **137839** | **1811** | **139650** |

![逐条求和再与权威总账对账](trace-walk-rollup.svg)

`turn.completed` 里写的是：

```json
"usage":{"inputTokens":137839,"outputTokens":1811,"reasoningTokens":405,"cacheReadTokens":120960},
"durationMs":14464
```

逐条求和**差 0**；`reasoningTokens = 69+98+90+68+0+80+0 = 405`、`cacheReadTokens` 加到 120960，同样对得上。这就是「汇总对账」的价值：哪天引擎漏发了一条 `model.step.completed`，这棵树自己会暴露差额，而不是悄悄少算。

**别把递增读成累计消耗**：input 从 13036 涨到 21907，是每步请求都带着完整历史、越带越长；这 7 个数是「每次请求各自的用量」，trace 把它们相加才得到总消耗。

### 6.2 权威值覆盖 root

最后一扫（`trace.ts:247-286`）处理终止事件：

```typescript
if (event.type === "turn.completed") {
  root.status = "completed";
  root.endedAt = envelope.ts;
  root.usage = event.usage;          // 权威，不自己累加
  root.durationMs = event.durationMs; // 14464
}
// agent.completed 给 run：
const elapsed = event.durationMs ?? wallMs(node.startedAt, envelope.ts);
```

所以根节点的 `14.5s` 是引擎算好、直接搬过来的；`t1.main` 那个看着一样的 `14.5s` 其实是 `19.359 → 33.822` 的墙钟差 `14463ms`，差 1ms 是事件发射先后造成的。异常结局（`capped` / `failed` / `cancelled`）打 badge，没有终止事件就标 `open` 并写进 `incomplete`。

### 6.3 三个计数是容器大小，不是累加出来的

```typescript
totals: { durationMs, usage,
          runs: runs.size,
          tools: allCalls.length,
          steps: [...steps.values()].reduce((sum, byIndex) => sum + byIndex.size, 0) }
```

`1 个 run / 7 步 / 7 次调用` 就是三个 Map 的 size。

---

## 7. 输出：树上的每个数字从哪来

![最终树与数字来源对照](trace-walk-tree.svg)

`renderTree()`（`trace.ts:388`）到这里只做单位换算，不再算任何业务数据：

```typescript
function ms(value: number): string {
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${Math.floor(value / 60_000)}m${Math.round((value % 60_000) / 1000)}s`;
}
function tokens(usage: Usage): string {
  const total = usage.inputTokens + usage.outputTokens;
  return total >= 10_000 ? `${(total / 10_000).toFixed(1)} 万 token` : `${total} token`;
}
```

`14464 → 14.5s`，`137839 + 1811 = 139650 → 14.0 万 token`，`1400 → 1.4s`。超过 4 个调用的 step 只列前 4 个并写「…还有 N 个调用」，避免长日志刷屏。同一棵 `TraceTree` 还能输出 `json`（给脚本和后续指标复用）和 `html`（单文件、零外部依赖、明暗主题自适应）。

---

## 8. `incomplete` 那两条从哪来

```text
incomplete (2)：
  - 8 处耗时由墙钟 ts 推断（无 durationMs）
  - 1 轮 step 边界由 model.step.completed 顺序推断（无 step 字段）
```

`8 = 7 次工具调用 + 1 个 run`。每一处推断原本都会写一条提示，`summarize()`（`trace.ts:306`）把同类提示压成带计数的一条，免得刷掉真正的异常。「1 轮」是压缩后的**提示条数**，不是「只有 1 个 step 靠推断」—— 本例 7 个 step 全是推断的。

这两条恰好就是 L2 要补的两个可选字段：`durationMs` 让耗时从事实读取，`step` 让分组从事实读取。补上后提示消失，但**这棵树的数值基本不会变**，因为这个例子里推断恰好和权威值对得上；老日志仍走推断兜底。

顺带一提：这份日志的 5 行 `evidence` 落盘记录里其实带着 `step` 字段（`{"kind":"evidence","id":"e1","turn":"t1","run":"t1.main","step":0,...}`），那是证据体系给引用编号用的，不在事件流里。L1 只消费 `EventEnvelope`，不碰这些记录，所以还是会走推断 —— 这也是为什么 `step` 值得正式加进事件协议。

---

## 9. 这棵树能回答什么，以及自己复现

拿到这棵树，这轮请求的三个问题一眼可见：

1. **耗时大头**：step 0 的 `quote` 与 `price_history` 并行 1.4s / 1.6s，两个数据源调用占了工具耗时的绝大部分；后面的 `indicators`、`calc` 都是毫秒级。
2. **token 大头**：7 步反复携带完整历史，input 从 1.3 万涨到 2.2 万，合计 13.8 万 input，其中 12.1 万命中缓存。要省成本，方向是减少步数或裁剪历史，不是换工具。
3. **执行问题**：`calc` 参数写错重试了两次，两次都是 1ms 失败；没有卡住的子 agent、没有未结束的调用。

复现命令（`bun` 不在 PATH 时用 `./node_modules/.bin/bun`）：

```bash
./node_modules/.bin/bun src/cli/main.tsx trace 01a25370-0298-7626-95a9-8023b13882b2
./node_modules/.bin/bun src/cli/main.tsx trace 01a25370-0298-7626-95a9-8023b13882b2 json
./node_modules/.bin/bun src/cli/main.tsx trace 01a25370-0298-7626-95a9-8023b13882b2 html > /tmp/trace-walk.html
```

想看完整的原始事件序列，直接对日志做一次过滤即可：

```bash
grep '"kind":"event"' ~/.tauric/tradingagents/sessions/01a25370-0298-7626-95a9-8023b13882b2.jsonl \
  | grep -E 'turn.started|turn.completed|agent.started|agent.completed|model.step.completed|tool.called|tool.completed|tool.failed'
```

---

## 10. 最容易搞混的六个点

| 容易以为是 | 实际是 |
| --- | --- |
| `turn` 是一整个会话 | 是会话里的一次提问；一整个会话是 `session`，一轮出一棵树 |
| `parent` 是比 run 更深的一个层级 | 只是把 run 挂到父 run 的关系指针；层级是 run |
| `call` 是信封上的字段 | 在事件体里；信封上只有归属类字段 |
| trace 会重新跑一遍请求来采集数据 | 只读已落盘的日志，不发起任何请求 |
| 总用量直接读 `usage.updated` 更准 | 它有 `turn` 没有 `run`，拆不到层级；L1 逐条求和，拿它做核对 |
| step 是模型思考的一段时间 | 是「一次模型请求 + 它提出的工具调用」的分组，锚点是 `model.step.completed` |
| 各步 input 递增说明累计消耗在涨 | 是每步请求携带的历史越来越长，7 个数是各自用量，相加才是总消耗 |
| 根节点的 14.5s 和 run 的 14.5s 是同一个数 | 前者来自 `turn.completed.durationMs`（14464），后者是墙钟差（14463） |

一句话收束：**「统计」是逐条 `model.step.completed.usage` 用 `add()` 求和、逐对 `tool.called/completed` 用 `ts` 相减；「汇总」是用 `turn / run+parent / call / step` 四个键把结果挂到树的不同层级，再用 `turn.completed` 的总账校验没有漏算。**

---

## 11. 延伸阅读：行业视角——envelope 代表什么，怎么传

前面 0.3 只列了本仓库的七个字段。这里补上它在行业里的位置和传递方式，免得把它当成这个项目自造的词。

先说术语地位：**「信封」是设计模式的通用叫法，个别标准把它写进了规范，但没有一条标准要求所有事件协议都叫这个名字。**

| 场合 | 地位 |
| --- | --- |
| SOAP（W3C 规范） | 正式术语：`<Envelope>` 是每条消息的根元素，包一个可选 `Header` 和必需 `Body`，命名空间区分 1.1 / 1.2 |
| 事件驱动架构 | 通行模式名：envelope（外层元数据）对 payload（业务数据）。Enterprise Integration Patterns 里有 Envelope Wrapper；CNCF CloudEvents 把同类字段标准化为 `id` / `source` / `specversion` / `type` / `time` / `subject` / `datacontenttype`，业内常称事实上的信封标准 |
| 本仓库 | 自定义协议沿用了这个模式名，不宣称遵循任何外部标准 |

中文里也常译成「封套」「消息壳」「包装层」，或者直接说「消息头 + 消息体」。

### 11.1 本质：控制面与数据面

**信封是消息的控制面，payload 是数据面。** 信封给基础设施看（队列、总线、日志、追踪系统），payload 给业务消费者看。分开之后，中间件不必理解业务内容也能干活。

![信封承载的控制信息与它支撑的能力](trace-walk-control-plane.svg)

行业里没有「必须有哪些字段」的清单，但常见控制信息就七类，各协议按需要裁剪：

| 类别 | 常见字段 | 解决什么 |
| --- | --- | --- |
| 身份 | `id` / `MessageId` | 去重、幂等：同一消息重试两次要能认出来 |
| 类型与版本 | `type`、`specversion` / `schemaVersion` | 路由给谁、按哪版结构解析 |
| 时间 | `time` / `occurred_at` | 排序、审计、重放 |
| 来源 | `source` / `producer` | 溯源、权限判断 |
| 因果关联 | `correlationId`、`causationId` | 把散在多处的消息串回同一次请求 |
| 顺序与分区 | `seq`、`partitionKey` | 分区内有序、发现丢包 |
| 追踪 | `traceparent`（W3C Trace Context） | 跨服务链路打通 |

边界怎么划，判断标准只有一条：**中间件需不需要读懂它才能干活**。路由键、类型、版本、时间、关联 id、序号放信封；订单金额、工具参数、模型用量放 payload；PII、密钥、卡号两边都别放。

### 11.2 三种封装形态

**逻辑上永远两层，物理上有三种放法。**

![嵌套式、分离式与帧式三种封装形态](trace-walk-encapsulation.svg)

| 形态 | 怎么放 | 谁这么用 | 特点 |
| --- | --- | --- | --- |
| 嵌套式 | 一个对象：外层字段 + `data` / `event` 内层 | 本仓库、CloudEvents JSON、Kafka value | 自包含，一条消息能独立存档 |
| 分离式 | attributes 在传输头，payload 在 body | CloudEvents HTTP binding、SOAP over HTTP、Kafka headers + value | 路由方只读头，不必反序列化 body |
| 帧式 | 固定 schema 的二进制帧，payload 是 `bytes` 字段 | gRPC / Protobuf、AMQP | 紧凑强类型，但要 schema 注册表 |

通用传递流程都一样：**组装 → 序列化 → 传输 → 先读外层 → 再拆内层**。区别只在外层放哪、用什么编码。

### 11.3 本仓库的五站传递

![从组装到消费的五站传递链路](trace-walk-delivery-chain.svg)

**① 组装**（`engine.ts:298`、`:328`）：裸事件塞进 `event` 字段，外层补上七个字段——`envelope()` 的代码和七个字段的用途见 0.3，这里不重复。

**② 进程内传递**（`engine.ts:763`）：带背压的数组，不是网络。`push()` 唤醒在 `for await` 里等着的读者；读者提前 `break` 会触发 `return()` 取消整轮。

```typescript
push(item) {
  if (this.closed || this.detached) return;
  this.items.push(item);
  this.wake?.();
}
```

**③ 落盘**（`session.ts:363`、`store/log.ts:115`）：这里多了第三层外壳。

```typescript
const record = (envelopes) =>
  this.write(envelopes.map((envelope) => ({ kind: "event", envelope })));
// LogWriter.append：
await this.handle.appendFile(values.map((v) => `${JSON.stringify(v)}\n`).join(""));
```

真实日志是 `{ kind:"event", envelope:{ v,seq,ts,...,event:{...} } }` 一行。`kind` 是**存储外壳**，因为同一个 `.jsonl` 还混存 `turn` / `model` / `evidence` 记录，读的人先靠它分清「这是事件还是轮次提交」。行业里通常只有两层，这里是三层。

**④ 拆封**（`trace.ts:344`）：先剥掉 `kind`，再做两层校验。

```typescript
const raw = value.kind === "event" ? value.envelope : value;  // 剥 kind
const parsed = parseEnvelope(raw);   // loose 校验信封 → 未知 type 跳过 → 严格校验事件体
```

走 `headless --jsonl` 的 stdin 管道时没有 `kind` 外壳（`headless/run.ts:74` 直接 `JSON.stringify(envelope)`），因为管道里只有事件，不需要区分记录类型——这也说明**存储外壳是为落盘服务的，不属于协议本身**。

**⑤ 消费**（`buildTrace()`）：先用信封的 `turn` / `run` / `parent` 分组建树，再从事件体读 `usage` / `call` 取数。trace 既读外层也读内层，因为它是诊断工具，不是只做路由的中间件。

### 11.4 行业小例子：CloudEvents 风格 + Kafka

```typescript
// 生产者：信封与 payload 同体，data 就是 payload
const msg = {
  specversion: "1.0", id: crypto.randomUUID(),
  source: "/quote-service", type: "quote.updated.v1",
  time: new Date().toISOString(),
  data: { symbol: "QQQ", price: 512.34 },
};
await producer.send({
  topic: "quotes",
  messages: [{
    key: "QQQ",                                  // 分区键
    headers: { type: msg.type, traceid: traceParent },  // 路由只读这里
    value: JSON.stringify(msg),                  // 整条消息，含 data
  }],
});

// 消费者：先读外层，再拆内层
for await (const m of consumer) {
  const type = m.headers.type.toString();        // 没反序列化 value 就能决定交给谁
  if (type !== "quote.updated.v1") continue;
  const event = JSON.parse(m.value.toString());
  handleQuote(event.data);                       // 到这里才碰 payload
}
```

`headers` 里重复放 `type` / `traceid` 是常见做法，不是 CloudEvents 强制；规范里的 HTTP binding 是把 attributes 映射到 HTTP headers、data 放 body，就是上面的**分离式**。

本仓库用的是嵌套式 + append-only 文件，因为**没有 broker 需要路由，也没有跨服务追踪**：没有重复投递所以不需要 `id` 去重；只有一个消费者所以 `type` 留在事件体里也无妨；`session + turn + run + parent + call` 恰好够重建「哪次提问 → 哪次运行 → 哪一步 → 哪次调用」，等于自己承担了 `correlationId` / `causationId` 的角色。信封没有照抄标准，只是把控制信息从业务内容里剥出来，留下单次回溯真正用得上的那部分。
