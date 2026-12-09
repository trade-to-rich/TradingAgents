# Trace 聚合逐步讲解：一次真实请求是怎么被算出来的

> 这份只做一件事：拿一份能跑出来的真实日志，从第一行事件一路走到最后那棵树。
>
> `可观测性实施方案-L1L2.md` 讲「L1 怎么设计、改哪些文件、怎么验收」；这份讲「拿到日志之后，具体哪几个数相加、哪两个时间相减、结果挂到树的哪一层」。前者是方案，后者是逐帧演示。
>
> 全文用的都是会话 `01a25370-0298-7626-95a9-8023b13882b2.jsonl`：46 行日志，提问「用一句话说明当前 QQQ 的趋势」，1 个 run、7 步、7 次工具调用，最后 `14.5s / 14.0 万 token`。复现命令在第 9 节。

---

## 0. 先立一个心智模型

### 0.1 先想清楚：要监控哪些维度

别从字段开始，从「跑完一次请求，我要能回答什么」开始。L1 的定位是**单次任务的离线回溯**（tracing），不是在线监控。一次请求结束之后，该能回答下面六类问题：

| 维度 | 要回答的问题 | 看哪些量 | 落在树的哪一层 |
| --- | --- | --- | --- |
| **1 结果与总量** | 这轮正常吗？总共花了多久、多少 token？ | 结局状态（`completed` / `capped` / `failed` / `cancelled`）、整轮 `durationMs`、总 `usage`、问题文本 | 根节点 |
| **2 执行结构** | 谁在做？谁派了谁？哪一步派了子 agent？ | run 层级与父子关系、step 数、`run_agent` 的派发位置 | run / step 节点 |
| **3 时间分布** | 14.5s 花在哪？哪一步、哪次调用最慢？ | 每个 run 的耗时、每次工具调用的耗时、并行还是串行 | 节点与调用的 `durationMs` |
| **4 用量分布** | 14 万 token 花在哪？为什么会越来越贵？ | 每步、每 run 的 input / output / reasoning / cacheRead，以及 `setAside` | 节点 `usage` |
| **5 具体执行** | 到底调了哪些工具？哪里失败、重试了几次？ | 工具名与参数标签、结果字符数、`failed` / `open`、`capped` 与 cap 原因 | 调用记录与 badge |
| **6 数据可信** | 这棵树本身能信吗？哪些数是推出来的？ | 缺失的终止事件、推断项、`incomplete`、逐条求和与权威总账的差额 | 树外附注 |

前五个维度看「这次请求发生了什么」，第六个看「这份诊断本身有多可靠」。少了第六个，前五个算出来的数容易被当成事实，而实际上不少是墙钟推断。

**明确不做的维度**：跨任务的 p50/p90、capped 率、每成功任务成本、趋势图，以及 SLO 与告警。这些要有足够的在线请求量才有意义，属于 L3 指标层和 L4 在线监控，当前不做（见 `可观测性实施方案-L1L2.md` 第六节）。

### 0.2 再想清楚：这些维度需要哪些钥匙

日志是**流水账**：引擎按顺序往下写，一行一个事件，不写「谁属于谁」。trace 是**账本**：把流水账按几个键重新分组，算出每组的耗时与用量，再拼成一棵树。

引擎侧一行代码都不用改。请求结束时日志已经写完了，`trace` 命令不发起任何请求、不进模型上下文、不影响会话恢复，它只是读文件。这就是「纯读侧、零侵入」的实际含义。

上面的维度决定了树要有四个层级，每个层级都得有一把能把事件归进去的键：

| 键 | 管什么 | 用到哪些事件 | 服务哪些维度 |
| --- | --- | --- | --- |
| `turn` | 一个会话多轮，切成一棵棵树 | `turn.started` / `turn.completed` | 1、6（权威总账） |
| `run` + `parent` | 主 agent 与子 agent 的父子层级 | `agent.started` / `agent.completed` | 2、3、4 |
| `model.step.completed` | 在每个 run 里切出「步」，也是 token 的唯一来源 | 它本身，外加其后的 `tool.called` | 2、4 |
| `call` | 把工具调用的头和尾配成一次 | `tool.called` / `tool.completed` / `tool.failed` | 3、5 |

![六类监控维度决定四把钥匙](trace-walk-dimensions.svg)

把维度、钥匙、结论串起来看，都是同一份日志里的问题：

| 想回答 | 得先有 |
| --- | --- |
| 「14.5s 主要花在取数上」 | `call` 配对出每次调用耗时，再用 `step` 锚点定位是哪一步 |
| 「14 万 token 主要是重复携带历史」 | `model.step.completed` 切出 7 步、逐条读 usage，再按 `run` 归组 |
| 「`calc` 参数写错、重试了两次」 | `call` 给出两次 `failed`，`step` 说明它们分处第 3、4、5 步 |

所以不是「日志里恰好有这四把钥匙，顺便拿来用」，而是**六类维度要求树有四个层级，四个层级各需要一个关联键**。少一把，对应那类问题就答不上来；维度 6 不靠新键，靠对账和 `incomplete` 标注。

![46 行事件经五遍扫描聚合成一棵树](trace-walk-overview.svg)

一句话总览：**统计是逐条 `usage` 求和与 `ts` 相减；汇总是用这四把钥匙把结果挂到树的不同层级，最后拿 `turn.completed` 的总账核对有没有漏算。**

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

七个信封字段里，`v`、`session` 对聚合没用；`ts` 用来算耗时；**`seq` 才是顺序的权威**，因为同一毫秒能发好几个事件（下面 `seq=74` 和 `75` 的 `ts` 就完全相同），按时间排会乱。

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

## 10. 最容易搞混的五个点

| 容易以为是 | 实际是 |
| --- | --- |
| trace 会重新跑一遍请求来采集数据 | 只读已落盘的日志，不发起任何请求 |
| 总用量直接读 `usage.updated` 更准 | 它有 `turn` 没有 `run`，拆不到层级；L1 逐条求和，拿它做核对 |
| step 是模型思考的一段时间 | 是「一次模型请求 + 它提出的工具调用」的分组，锚点是 `model.step.completed` |
| 各步 input 递增说明累计消耗在涨 | 是每步请求携带的历史越来越长，7 个数是各自用量，相加才是总消耗 |
| 根节点的 14.5s 和 run 的 14.5s 是同一个数 | 前者来自 `turn.completed.durationMs`（14464），后者是墙钟差（14463） |

一句话收束：**「统计」是逐条 `model.step.completed.usage` 用 `add()` 求和、逐对 `tool.called/completed` 用 `ts` 相减；「汇总」是用 `turn / run+parent / call / step` 四个键把结果挂到树的不同层级，再用 `turn.completed` 的总账校验没有漏算。**
