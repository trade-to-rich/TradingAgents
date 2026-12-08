# 代码走读：一个生产级 agent 循环

> 样本：`/Users/aurelzhong/trade/TradingAgents/src/agents/loop.ts`（609 行，TypeScript）  
> 这是 Tauric Research TradingAgents v1.0.1 的核心编排文件。  
> 主文档 `agent-interview-guide.md` 讲"机制为什么这么设计"，本文讲"代码具体长什么样"。  
> **首读路线见第十五章**：本文已经从 `loop.ts` 走读扩成"主循环 + 上下文治理 + 各模块实现"的合集，不要按 1→17 一口气顺读。



---

## 一、为什么值得读这个文件

它是**纯 ReAct 循环 + 工程外壳**的标准样本，而且：

- 主 agent 和所有子 agent 共用同一个 `runAgent()`，靠 `spec` 区分 —— 一份代码两用
- 每一层工程处理都能对应到一个具体问题（预算、上下文、并发、收尾）
- 609 行，读完约 40 分钟，比读 LangGraph 源码轻得多

**读完你应该能回答**：一个"能上生产"的循环，比白板版 20 行多了什么、每一样是为了防什么。

---

## 二、全景：609 行分四块

| 行号          | 内容       | 作用                                                                    |
| ----------- | -------- | --------------------------------------------------------------------- |
| 36-123      | 类型定义     | 契约：`Caps`（预算）/ `AgentSpec`（怎么跑）/ `AgentOutcome`（跑完返回什么）               |
| 126-193     | 入口 + 初始化 | 建 messages、算 reserve、设时间墙                                             |
| **194-343** | **主循环**  | 七步，核心中的核心                                                             |
| 349-602     | 辅助函数     | `answerOf` / `capReached` / `outputLimit` / `runCalls` / `streamStep` |

### 类型定义里最该看的两处

**`Caps`（36-50）** —— 预算不是单个 `max_steps`，而是四维：

```typescript
export type Caps = {
  steps: number;          // 可调工具的步数；最终答案那一步额外算
  tokens?: number;        // 本次 run 的 token
  turnTokens?: number;    // 整个 turn 的 token（跨多次 run，如子 agent）
  timeMs?: number;        // 整个 run 的墙钟时间，含最终答案
  reserveMs?: number;     // 从 timeMs 里切给最终答案的部分
};
```

**为什么分 `tokens` 和 `turnTokens`**：一次 turn 里可能跑多个 run（主 agent + 若干子 agent）。单个 run 不超限、但整体爆了，需要 `turnTokens` 靠 `spentTokens()` 回调累计。

**`AgentOutcome.status`（92）** —— 四种结束方式，**这就是可观测里 `stop_reason` 的来源**：

```typescript
status: "completed" | "capped" | "cancelled" | "failed"
```

---

## 三、入口与初始化（126-193）

```typescript
export async function runAgent(spec, brief, deps, history = []) {
  const started = now();
  const messages: Message[] = [...history, { role: "user", text: brief }];
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  let cap: Cap | undefined;
```

**注意 `messages` 的构成**：`history`（之前轮次）+ `brief`（本次任务）。子 agent 的 `history` 是空的，主 agent 的 `history` 是会话历史 —— 同一套代码，行为不同。

### 时间墙与 reserve（153-165）

```typescript
const { timeMs } = spec.caps;
const reserve = timeMs === undefined ? 0
  : Math.floor(spec.caps.reserveMs ?? Math.min(deps.finalGraceMs ?? MODEL.finalGraceMs, timeMs / 4));

const deadline = new AbortController();
const timer = timeMs === undefined ? undefined
  : setTimeout(() => deadline.abort(), Math.max(0, timeMs - reserve - (now() - started)));
```

**600 秒预算 → reserve 120 秒 → 采集阶段 480 秒就 abort**，剩 120 秒专供写答案。

### 触顶后重设墙（174-183）

```typescript
const reachCap = (reached: Cap) => {
  cap = reached;
  clearTimeout(timer);
  const toWall = Math.max(0, Math.floor(timeMs - (now() - started)));
  wall = AbortSignal.timeout(toWall);       // ← 答案阶段的硬墙
  work = AbortSignal.any([deps.signal, wall]);
  deps.emit({ type: "notice", code: `cap_${reached}`, ... });
};
```

**两层计时**：一层管"何时停止采集"，一层管"答案写到何时必须停"。`work` 是"当前生效的中断信号"，会随阶段切换。

---

## 四、主循环七步（194-343）

```text
for (let step = 0; ; step++) {

  ① 检查预算
     reached = capReached(caps, step, tokens, turnTokens, elapsed)
     if (reached) reachCap(reached)

  ② 判定收尾模式
     const final = cap !== undefined

  ③ 裁上下文
     fitToWindow(bound, system, messages, tools, output, measured)
     → 裁不动就 return failed("too much context")
     → 裁了就 emit notice(contextElided)（只报一次）

  ④ 组装请求
     request = final ? [...messages, {role:"user", text: WRAP_UP}] : messages
     hurried = final && cap === "time" ? spec.hurriedSampling : undefined

  ⑤ 调模型
     result = await streamStep(stepSpec, request, final, limit, work, ...)
     累加 usage（含 setAside 的、被丢弃尝试的用量）

  ⑥ 处理错误（248-293）
     deps.signal.aborted        → cancelled
     result.compact             → elideOldest + 缩窗口 + step-- + continue（重试一次）
     timedOut()                 → reachCap("time") + continue
     final && aborted && wall   → 答案撞墙：有内容就报 answerCut，没内容报 answerEmpty
     其它 aborted               → cancelled
     其它 error                 → failed

  ⑦ 判终止 or 执行（308-342）
     if (calls.length === 0 || final)
         → 收尾：assistant 消息里**过滤掉 tool-call**，返回 answerOf(...)
     else
         → messages.push(assistant)
         → runCalls(...)  并发执行
         → messages.push({role:"tool", results})
         → 若某个工具"交给人"（ends）→ 以它的结束语收尾
}
```

**`step--`（257 行）是个细节**：上下文超限重试时把步数退回去，这次重试不消耗预算。

|                |   |                                                                                                                                        |
| -------------- | - | -------------------------------------------------------------------------------------------------------------------------------------- |
| \*\*`308` 的 \` |   | final`**：收尾模式下即使模型还想调工具，也一律结束——因为工具已经被 `toolChoice: "none"`禁掉了，它硬生成的`tool-call` 不执行、不保留（`parts.filter(p => p.type !== "tool-call")\`）。 |

---

## 五、对照：白板 20 行 vs 这里

| 白板版                                | 这里的对应                                      | 多出来的是什么                                        |
| ---------------------------------- | ------------------------------------------ | ---------------------------------------------- |
| `for _ in range(max_steps)`        | `for (let step = 0; ; step++)`             | 循环无上限，预算在内部判——因为要区分 steps / tokens / time      |
| `create(model, messages, tools)`   | `streamStep(...)`                          | 流式 + 按错误类型重试 + 上下文超限重试 + 用量统计                  |
| `messages.append(model_dump)`      | `messages.push({role:"assistant", parts})` | 用 `parts` 数组装 text / reasoning / tool-call 三种块 |
| `if not msg.tool_calls: return`    | `if (calls.length === 0 \|\| final)`       | **多了 `\|\| final`**——收尾时即使有调用也结束               |
| `REGISTRY.get(call.function.name)` | `runCalls(...)`                            | 并发分组 + 超时 + 错误分类 + 事件发射                        |
| `except → ERROR 文本`                | `recovery.ts` 的 `underPolicy`              | 错误分种类：可重试的等待后重试，不可重试的直接抛                       |

---

## 六、四个真正值得学的设计

### ① Caps 触顶：停的是「干活」，不是「说话」

**先说人话**：预算（步数 / token / 时间）用完后，系统**不再查资料、不再调工具**，但它**不会直接杀掉这次运行**——而是把模型切进「最后一次、只准写答案」的模式，用剩下的额度把已经找到的东西讲清楚。

这就是结果状态 `capped` 的意思：**活儿提前停了，答案还在**。用户主动取消是 `cancelled`，真出错了才是 `failed`。如果预算一到就把进程砍了，用户连半句结果都拿不到，这个设计就是为了不出现那种情况。

模块注释（第 8 行）：

> *Caps end the work, not the answer: when one is reached the loop stops what is running and asks for one final step without tools, bounded by its own output limit and grace period.*

**中文**：预算触顶时结束的是工作，不是答案。任一预算触顶后，循环停下正在做的事，再要一次「不带工具」的最终输出；这次输出有自己的 token 上限和宽限时间。

**具体发生了什么**（以 600 秒预算、留 120 秒写答案为例）：

```text
0–480s    正常循环：模型可以调工具查资料、推理
480s      采集墙到期 → reachCap("time")，cap 被设上
480–600s  final 模式：追加 WRAP_UP「别查了，直接写答案」+ toolChoice:"none"
600s      答案也撞墙 → 有写出的文字就返回，状态 capped
```

`WRAP_UP` 的原文（`prompts.ts` 第 98 行）是：

> You have reached the limit for this question. Do not call tools. Write your final answer now from what you have, and say what is missing.

**中文**：本题已达上限。不要调用工具。用现有信息立刻写最终答案，并说明缺了什么。

注意最后那句「说明缺了什么」——`capped` 的答案允许不完整，但必须诚实标出缺口，不能装作做完了。

三处代码配合：

```typescript
204:  const final = cap !== undefined;           // 触顶 → 切模式，不是退出
228:  const request = final ? [...messages, {role:"user", text:WRAP_UP}] : messages;
308:  if (calls.length === 0 || final) { ... return end("capped", ...) }
```

**`capped` 和另外三种结束方式的区别**：

| 结束方式        | 触发                         | 有没有答案   | 用户看到什么    |
| ----------- | -------------------------- | ------- | --------- |
| `completed` | 模型自己不调工具了                  | 有       | 正常回答      |
| `capped`    | 预算触顶，强制收尾                  | 有，可能不完整 | 回答 + 触顶事件 |
| `cancelled` | 用户 / 外部主动取消                | 没有      | 直接中断      |
| `failed`    | 真错误（上下文 / provider / 内容过滤） | 没有      | 错误说明      |

**答案撞墙时**（265–285 行）：已经写出的文字会保留并返回；一个字都没写就发 `answerEmpty` 事件说明预算太短，而不是留白。

**228 的注释很关键**：

> *The wrap-up instruction is for this request only; the saved conversation does not keep it.*

WRAP_UP 只拼在本次请求里，**不进 `messages`**——否则下次 resume 会看到一条莫名其妙的"你到限制了"。

`toolChoice: "none"` 在 `streamOnce`（452-455）：

```typescript
tools: deps.registry.specs(spec.tools),           // 工具声明照旧传（保持 prompt 前缀，缓存不失效）
...(final ? { toolChoice: "none" as const } : {}), // 但调不了
```

**为什么要保留 `tools` 声明**：如果直接把 tools 去掉，prompt 前缀会变，前缀缓存全部失效。所以照旧传工具列表，只是用 `toolChoice: "none"` 让模型不能真的调用。模型硬生成的 `tool-call` 会在 308–313 行被过滤掉，不执行、不保留。

### ② 两层时间墙

```text
第 1 层（153-165）：deadline 在 (timeMs - reserve) 时 abort → 停止采集
第 2 层（174-183）：reachCap 后设 wall = timeout(timeMs - elapsed) → 答案的硬截止
```

**为什么两层**：一层是"优雅停止"（给答案留时间），一层是"意外兜底"（答案写太久也要砍）。


### ③ 工具并发分组（586-598）

**先说人话**：模型一次可能返回好几个工具调用。它们的结果要**按原来的顺序对应回消息**，但不一定要一个一个排队等。这段代码做的是：

> **只有「连续且都安全」的调用才并发；有副作用的调用单独跑，并把前后两段隔开。**

下面是补齐变量、加上注释后的代码（对应源码 585-601 行）：

```typescript
// 结果按 calls 的原始下标存。谁先跑完谁后跑完都行，不会串位。
const outcomes: ToolOutcome[] = new Array(calls.length);

// start = 当前分组的起点。一组全部跑完，才推进到下一组。
for (let start = 0; start < calls.length; ) {

  // 先假设这一组只有第 start 个调用。
  let end = start + 1;

  // 只有第一个调用本身是「可并发」时，才向后贪心合并连续的安全调用。
  if (deps.registry.parallelSafe([calls[start] as ToolCall])) {
    while (end < calls.length && deps.registry.parallelSafe([calls[end] as ToolCall])) {
      end++;                       // [start, end) 这一整段都可以同时跑
    }
  }
  // 如果第 start 个不安全：end = start + 1，这一组只有一个，单独跑。
  // 关键点：不安全调用会把前后两段安全调用切开，绝不与它们重叠。

  // next 是本组共享的「下一个待领取的下标」。所有 worker 从同一个队列取任务。
  let next = start;

  const worker = async () => {
    while (next < end) {                                  // 领不到任务就退出
      const index = next++;                                // 同步取号，不会两个 worker 拿到同一个
      outcomes[index] = await runOne(calls[index] as ToolCall, index);  // 结果写回原下标
    }
  };

  // 起 min(全局并发上限, 本组数量) 个 worker；每个 worker 循环取任务，而不是只跑一个。
  // CALLS.atOnce = 4：一组里最多 4 个同时跑；组里只有 2 个就只起 2 个。
  await Promise.all(
    Array.from({ length: Math.min(CALLS.atOnce, end - start) }, worker)
  );

  start = end;   // 本组全部完成，才进入下一组 —— 这就是「隔开副作用」的实现方式
}
```

**逐处拆解，每处解决一个问题**：

| 代码                                       | 解决什么                                                            |
| ---------------------------------------- | --------------------------------------------------------------- |
| `outcomes = new Array(calls.length)`     | 结果按下标存；并发完成顺序乱了，也不会把 A 的结果塞给 B                            |
| `start` / `end`                          | 把一串调用切成「连续安全段」和「单独的不安全调用」                                  |
| `parallelSafe([call])`                   | 问注册表：这个工具能不能同时跑。实现是 `calls.every(c => 该工具.parallelSafe === true)` |
| `let next = start` 配合 `next++`           | 共享任务队列；JS 单线程下 `next++` 不会被两个 worker 领到同一个下标                   |
| `Math.min(CALLS.atOnce, end - start)`    | 并发度取「全局上限」和「本组数量」的较小值，避免起一堆空 worker                          |
| `await Promise.all(...)` 后才 `start = end` | 本组全跑完才进下一组，这是副作用隔离的关键                                      |

**用具体例子走一遍**：

```text
模型一次返回：[查A] [查B] [下单] [查C] [查D]

第 1 组：start=0，查A 安全 → 查B 安全 → 下单不安全，停
         = [查A] [查B] 并发（最多 4 个，这里只有 2 个）
         等它们全部完成

第 2 组：start=2，下单 不安全 → end=3，只有它自己，单独跑
         等它完成

第 3 组：start=3，查C 安全 → 查D 安全 → 到底
         = [查C] [查D] 并发

结果：outcomes[0..4] 仍按原顺序，和 calls 一一对上
```

#### 并发乱序，怎么知道哪个结果对应哪个调用？

两层对应机制，别混在一起：

**第一层：代码内部按「原始下标」写回。**

```typescript
const index = next++;                                  // 先领号，再 await
outcomes[index] = await runOne(calls[index], index);    // 结果写回领到的号
```

`index` 在 `await` **之前**就取好了。就算第 2 个调用比第 1 个先返回，它也是写进 `outcomes[1]`，不会串位。`next++` 是同步操作，JS 单线程下不会被两个 worker 领到同一个号。所以 `Promise.all` 不在乎谁先完成——数组下标已经把身份钉死了。

**第二层：给模型看时按 `callId` 对应。**

每次工具调用都带一个模型/供应商生成的 `callId`（`ToolCall = { callId, name, args }`）。`runOne` 返回的 `ToolOutcome` 会把同一个 `callId` 带回来，最后按原顺序回灌：

```text
调用：  [c1 get_quote(AAPL)] [c2 get_quote(MSFT)] [c3 place_order]
结果：  [c1 → 186.2]         [c2 → 421.7]         [c3 → 已成交]
```

即使 c2 最先跑完，它也带着 `c2` 这个 id 回去。模型靠 `callId` 把 tool 结果对回自己的 tool-call，**不能靠工具名**——因为同一个工具可能同时调了好几次，名字一样但参数不同。这就是 OpenAI / Anthropic function calling 协议里 `tool_call_id` 的作用。

一句话记：**代码里靠下标，协议里靠 callId。**

**为什么不直接 `Promise.all(calls.map(runOne))`**：那样会把「下单」和「查行情」混在一起跑——查到的可能是下单前的价格，语义错了；而且异常和结果顺序更难对应。分段并发拿到的收益够用，同时保住了语义和顺序。

**`parallelSafe` 谁说了算**：工具注册时声明。只读查询（行情、财报、技术指标、计算）标 `true`；写操作（下单、退款、发邮件、写库、记忆写入）标 `false`。没标或查不到工具定义时 `every` 返回 `false`，按保守方式单独跑。

### ④ `answerOf`：答案不是「最后一条消息」

**先回答「找它干嘛、有什么用」**：`runAgent()` 结束时要返回 `AgentOutcome`，里面有一个字段 `answer: string`。这个 `answer` 是整次运行的**唯一产物**，下游全都靠它：

- CLI 把它打印给用户看
- engine 发 `agent.completed { report: answer }`
- 子 agent 把它当作自己交给主 agent 的报告（`delegation.ts` 第 306 行：`const report = outcome.answer.trim()`）
- headless 模式在它上面做引用编号（`numberCitations(outcome.answer, ...)`）

**别误解成"它主要是为多 agent 通信服务的"**。单 agent 一样离不开它：CLI 打印、engine 发事件、headless 出报告，全都要 `answer`。子 agent 回传只是它最重要的消费者之一——`delegation.ts` 把 `outcome.answer.trim()` 当报告交回主 agent，所以挑错会直接污染主 agent 的上下文。但**通信本身是 `run_agent` 工具 / 委派引擎的事**，`answerOf` 只负责把流水账收敛成那段要交出去的文本，不负责传递。

所以系统必须把 `messages` 那一堆东西**收敛成一个字符串**。但 `messages` 是完整流水账：用户问题、模型的"我先查一下"、工具调用、工具结果、模型结论、又一条工具调用……全混在一起。模型输出里也没有 `isFinalAnswer` 这种标记字段。

`answerOf` 就是这条收敛规则：**从流水账里挑出哪段文字算"最终答案"**。挑错了，用户看到的就是"我先查一下"或者空白，子 agent 交给主 agent 的也是过程废话。

#### 子 agent 究竟把什么交回主 agent？

**交给主 agent 的只有报告字符串**，不是整段 messages。`delegation.ts` 第 243 行，`run_agent` 工具的返回是：

```text
payload = { agent: agentFile.name, status, report: result.report }
```

`report` 就是 `answerOf` 挑出来的 `outcome.answer.trim()`；`summary` 取报告首行；`status` 是 completed / capped / failed。主 agent 的上下文里只多这一条工具结果。

**中间过程没有进主 agent 上下文**，但也没被丢掉：

- **会话日志，不是记忆组件**：`delegation.ts` 第 315 行 `this.runs.push({ run, agent, status, messages: outcome.messages })` 先留在 `TurnRuntime`；turn 结束时 `engine.ts` 第 511 行把 `runs` 放进 outcome，`session.ts` 第 376 行把它写进本地会话日志的 `TurnEntry`。写盘时用 `withoutReasoning()` 去掉了 reasoning（`session.ts` 第 780 行），其余文本和工具调用都保留，可审计 / 回放。
- **事件流**：子 agent 运行期间的 model step、tool 事件、终止事件照常发到 session，可观测里查得到。
- **不是写进 `engine/memory.ts` 的长期记忆**。那里只写用户笔记、决策（`decisions.jsonl`）和后续验证 / 教训，而且要模型显式调用 `record_decision` / note 工具才会写。子 agent 的逐轮轨迹不会自动变成"记忆"。
- **evidence 引用**：子 agent 的 evidence 作用域挂在同一 turn 下，报告里可以写 `e7` 这种引用。主 agent 需要细节时用 `evidence` 工具展开，不必把大段原始结果塞进上下文。

**为什么不把 messages 全交回去**：那等于把子 agent 的"我先查一下"、工具原始输出、理由块全倒进主 agent 的上下文，既撑爆窗口又污染判断。子 agent 是一次**上下文隔离的委派**，边界上只过结论。

**没报告就是失败**：第 307-314 行，`status` 是 completed / capped 但 `report` 为空时，会被改判为 `failed / no_report`。这就是 `answerOf` 必须挑对的原因——挑不出来，这次子 agent 直接算失败。

#### 调用过程具体怎么记的

记录分两层，都写进本地会话日志。目录规则在 `config/paths.ts:28,37-44`：

```text
根目录 = TRADINGAGENTS_HOME（必须绝对路径）
         否则 = ~/.tauric/tradingagents
会话日志 = <根目录>/sessions/<session-id>.jsonl
```

CLI 传给 `Session.start()` 的就是 `paths.home`（`cli/main.tsx:337`）。同一目录还有 `<id>.lock`（并发锁）、`<id>.local`（被裁掉结果的本地原文）等文件。当前这台机器上没设置 `TRADINGAGENTS_HOME`，默认的 `~/.tauric/tradingagents/sessions` 目录也还不存在。

两层记录都写进这个 JSONL：

*（子 agent 轨迹的两层记录：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

**① 事件流：按时间记每一步**

每条事件包成 `EventEnvelope`：

```text
{ v, seq, ts, session, turn, run, parent, event }
        │              │      │      └── 子事件：type + 字段
        │              │      └── 父 run（主 agent 的 run id）
        │              └── 本次 agent run（形如 t1.equity.1）
        └── 单调递增序号 + 时间戳
```

子 agent 的关键事件：

| 事件                    | 记了什么                                         |
| --------------------- | -------------------------------------------- |
| `agent.started`       | agent 名、展示名、tier、model、`call`（主 agent 的哪次 `run_agent` 调用） |
| `model.step.completed` | finish reason、input / output / reasoning token、setAside        |
| `tool.called`         | callId、工具名、参数、人类可读 label、工具 kind                     |
| `tool.completed`      | 摘要、字符数、evidence id（`e7`）、`asOf`、预览                  |
| `tool.failed`         | 错误码与说明                                       |
| `notice`              | 上下文裁剪、触顶（`cap_*`）、答案被砍等告警                       |
| `agent.completed/capped/failed` | 每个 run 恰好一个终止事件，一个 run 只会结束一次               |

事件是**边跑边写**的（`session.ts` 第 351-362 行），不管调用方有没有读事件流，都会落盘。

**② 轮次记录：按 agent 记完整上下文**

turn 结束时写一条 `{ kind: "turn", ... runs: [...] }`，每个子 agent 一条 `RunRecord`：

```typescript
type RunRecord = { run: string; agent: string; status: string; messages: Message[] };
```

`messages` 就是子 agent 那次 run 的完整 `messages`（用户 brief、assistant 文本与 tool-call、tool 结果、结论），但**写盘前用 `withoutReasoning()` 去掉了 reasoning**。所以复盘时能看到它说了什么、调了什么、拿到什么，看不到它的内部思考链。

**怎么用这些记录优化子 agent**：

```bash
# 1. 找出这个 turn 里所有子 agent run 的 id 和来源调用
jq -r 'select(.kind=="event" and .envelope.event.type=="agent.started")
      | [.envelope.turn, .envelope.run, .envelope.parent, .envelope.event.agent, .envelope.event.call] | @tsv' \
  "$HOME/.tauric/tradingagents/sessions/SESSION_ID.jsonl"

# 2. 按 run 过滤出某个子 agent 的完整时间线
jq -c 'select(.kind=="event" and .envelope.run=="t1.equity.1")
      | .envelope.event' "$HOME/.tauric/tradingagents/sessions/SESSION_ID.jsonl"

# 3. 取出该子 agent 落盘的完整 messages（无 reasoning）
jq -c 'select(.kind=="turn") | .runs[] | select(.run=="t1.equity.1") | .messages' \
  "$HOME/.tauric/tradingagents/sessions/SESSION_ID.jsonl"
```

有了这两层，就能做真正的迭代：

- **算成本**：按 `run` 汇总 `model.step.completed` 的 token、步数、工具调用数，找出哪个 agent 最贵
- **算延迟**：同一个 `run` 里首末事件 `ts` 相减，定位卡在哪一步
- **查失败**：筛 `tool.failed` / `agent.failed` / `notice`，看是数据问题、参数问题还是触顶
- **找浪费**：反复调同一个工具、被 `contextElided` 裁过、`setAside` 重试，都是 prompt 或工具描述该改的信号
- **看依据**：报告里的 `e7` 能对应回 `tool.completed` 的 evidence id，检查它当时到底看到了什么数据
- **做 A/B**：同一批问题跑两版 agent 配置，对比成功率、步数、成本和报告质量

一句话：**事件流负责"当时发生了什么"，runs[].messages 负责"它当时看到了什么"，两者合起来才能复盘一个子 agent 为什么这么答。**

**一句话**：要找的答案是**最后一次「真干活」的工具调用之后，模型写下的文字**。不是数组里最后一条消息，也不是最后一条消息里的文字。

为什么不能直接取最后一条？因为模型在调用工具的**同一条 assistant 消息**里，经常顺手写一句过程说明：

```text
"我先查一下行情" + tool-call(get_quote)
```

这句话是**进度**，不是结论。真正的结果往往在后续某条只有文字的 assistant 消息里。

代码（源码 350-367 行，加注释后）：

```typescript
function answerOf(messages, registry) {
  // 判定器：这条 assistant 消息里有没有工具调用。
  // research = false → 任何工具调用都算
  // research = true  → 只算「研究类」调用（data / compute / agent），排除 control
  const calls = (research) => (m) =>
    m.role === "assistant" &&
    m.parts.some(p =>
      p.type === "tool-call" &&
      (!research || registry.kindOf(p.name) !== "control")
    );

  // 取 index 之后的所有 assistant 文本：跳过 tool 消息和 reasoning，
  // 每段去掉首尾空白，再用空行拼起来。
  const textAfter = (index) =>
    messages
      .slice(index + 1)
      .flatMap(m => m.role === "assistant" ? m.parts : [])
      .flatMap(p => p.type === "text" && p.text.trim() ? [p.text.trim()] : [])
      .join("\n\n");

  // 第一轮：最后一次「任意调用」之后写了什么。
  // 第二轮：若为空，退回最后一次「研究类调用」之后写了什么。
  return textAfter(messages.findLastIndex(calls(false)))
      || textAfter(messages.findLastIndex(calls(true)));
}
```

**三个关键设计**：

| 代码                                         | 解决什么                                             |
| ------------------------------------------ | ------------------------------------------------ |
| `calls(research)` 带开关                        | 同一个判定器既能找「任意调用」，也能找「排除 control 的研究调用」       |
| `textAfter` 只捞 `type === "text"`             | tool 结果是证据，reasoning 是思考，都不算答案；只要模型写给用户的话     |
| `textAfter(...) || textAfter(...)`           | 第一轮为空时退到研究类调用，避免被最后的记账类调用带偏                |

#### 为什么不在工具执行完就直接返回？

这个想法的前提有两个不成立：

1. **执行那一刻不知道是不是最后一次**。循环不是预先排好的计划，而是"调完工具 → 把结果塞回 messages → 再问模型下一步"。只有模型下一次输出不再调工具（或预算触顶）时，代码才知道要结束了。在那个时刻之前，任何一次执行都可能是中间步骤。
2. **工具执行返回的不是答案，是证据**。答案是模型**看到工具结果之后**写下的文字，发生在工具执行之后的下一次模型调用。若在最后一次执行后直接返回，返回的是行情 / 财报数据，不是结论。

那终止那一步为什么不直接 `return result.text`？因为终止那一步**可能一个字都没写**：

- 模型写完结论后又调了一个控制类工具（上面 [4] 的情况），最后一步只有工具调用
- 超时撞墙时 `result.text` 可能是空的，只能从之前写的内容里捞
- 人工确认结束的路径里，结束语来自工具的 `ends`，不是当步的文本

正常结束、`capped` 结束、人工交接结束是三条不同路径。如果每条路径各写一遍"从哪取文本"，很快就会不一致。`answerOf` 把这件事收敛成**一条对所有路径都成立的规则**：结束后，从完整 messages 里按语义挑最后一段有效文字。它不参与通信，也不参与调度，只做这一件收敛。

**为什么不让模型直接给一个 `answer` 字段**：function calling 协议里，assistant 的输出是 `text / reasoning / tool-call` 混合的 `parts` 数组，没有"这段是最终答案"的标志位；工具结果是独立的 `tool` 消息，也不是模型写的话。要在协议层加字段就得改模型和供应商，成本太高。所以在本地用一条确定性规则挑，不依赖模型自觉。

**为什么需要 fallback，用一个具体序列看**：

```text
[0] user      查 QQQ 的 RSI
[1] assistant "我先查价格" + tool-call(quote)       ← 过程，不是答案
[2] tool      quote 的结果
[3] assistant "RSI 68，接近超买"                    ← ★ 真正的答案
[4] assistant "顺便记一下这次判断" + tool-call(record_decision)
[5] tool      record_decision 的结果
[6] assistant （无文字）
```

- 直接取最后一条 assistant → 空。
- `calls(false)` 找到 [4]，`textAfter(4)` → [5] 是 tool、[6] 没文字 → 还是空。
- `calls(true)` 跳过 [4]：`record_decision` 是 `kind: "control"`（记账类，`engine/memory.ts` 第 172 行），`evidence` 也是 control。它们都不算研究调用。于是找到 [1]，`textAfter(1)` 捞到 [3] 的 `"RSI 68，接近超买"` → **正确**。

工具种类来自注册表：`data` / `compute` / `agent` 算研究类，`control` 是记账与控制类（本仓库的 `record_decision`、`evidence`、memory 与 delegation 控制工具都是）。`kindOf(name) !== "control"` 就是在排除后者。

**没有工具调用时怎么办**：`findLastIndex` 找不到会返回 `-1`，`textAfter(-1)` 就是 `slice(0)`——把全部 assistant 文本当答案。这正好是普通单轮问答的情况。

一句话记：**`answerOf` 不是"取最后一条"，而是"最后一次真干活之后写了什么"。**

---

## 七、上下文治理总览：先分清「压历史」和「裁材料」

> 这一章只回答**什么时候压、什么时候裁**，不展开实现。先有这张骨架图，再看第八、九章的代码才不会混。

### 7.0 一句话分辨

```text
compaction（compaction.ts）：聊太多轮了 → 写一份纪要，替换老对话
budget    （budget.ts）    ：这次请求装不下 → 把老工具结果换成编号
```

**一个管"历史太长"，一个管"这次请求太大"。** 两者不是同一件事的两种叫法，触发时机、处理对象、损失都不同。

*（两层上下文治理的时间线：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 7-1　轮间压缩对话，轮内裁剪工具结果；两者位置、手段、损失都不同。*

### 7.1 时间线：谁在什么时候出手

```text
【第 5 轮开始前】
  compactionPlan：history + 新问题 > 窗口的 1/2 吗？
    否 → 什么都不做
    是 → 调模型写纪要，替换老轮次

【第 5 轮 · 第 1 次模型调用前】
  fitToWindow：system + messages + tools 超窗口吗？
    否 → 直接发
    是 → elideOldest 把老工具结果换成 e1 指针，再发

【第 5 轮 · 第 2 次调用前】（第 1 次调了工具，结果加进来了）
  fitToWindow 再查一遍，可能再裁一条

...重复到这轮结束...

【第 6 轮开始前】
  compactionPlan 再查
```

**所以"每轮内不压缩对话"是对的，但"每轮内不裁剪"是错的**——一轮里可能调十几次模型，每次调用前都会检查，必要时裁一条。

### 7.2 两者对照

| | compaction（轮间） | budget（轮内） |
| --- | --- | --- |
| 触发时机 | 两轮之间，用户还没问下一句 | **每次模型调用前** |
| 触发条件 | 历史累积 > 窗口 1/2 | 这次请求拼出来 > 窗口 |
| 处理对象 | 老的**整轮对话**（"经历"） | 老的**工具结果**（"材料"） |
| 手法 | 调模型写摘要 | 换成 `e1` 指针 |
| 损失 | **有损**（过程丢，结论留） | **无损**（能按 id 取回） |
| 节省量 | 几万 token | 几千字符 |
| 频率 | 偶发 | 高频（每步检查） |
| 失败后果 | 原样保留，不替换 | `failed("too much context")` |

### 7.3 为什么同一轮内不压缩对话

1. **这一轮问答还没说完**——压了会破坏当前上下文
2. **压缩贵**——一次完整模型调用，不能每步都做
3. **会破坏指代**——用户刚说"对比这两个"，它需要看到"这两个"是什么

### 7.4 三层关系：compaction 内部也要借 budget

`compaction.ts` 里 import 了 `budget.ts`：

```typescript
import { elideOldest } from "../agents/budget.js";
```

看到这行最容易产生的疑问是：

> 要压缩 30 轮历史，可这 30 轮本身就塞不进窗口，那模型怎么读得完？读不完又怎么写纪要？

**答案是：模型读的不是这 30 轮原始消息，而是一份把 30 轮转成文字后的 transcript。**

```text
原始形态：Message[]  （数组，含 role / parts / tool results）
        ↓ render() 转成文本
交给模型：一整段 JSON lines 文本
```

装不下的时候，**在副本上**把大块工具结果换成指针，再把精简后的文本交出去：

```typescript
const copy = structuredClone(messages);                    // ① 先复制，原历史不动
let text = render(copy);                                    // ② 转成文本
while (text.length > budget && elideOldest(copy) > 0) {     // ③ 在副本上换指针
  text = render(copy);                                      // ④ 重新转
}
```

注意 `elideOldest(copy)` 动的是 `copy` 不是 `messages`。**原历史一个字节都没改**，会话日志里仍是完整内容。

所以“借 `elideOldest` 腾地方”的准确含义是：

```text
不是改真实历史
而是把历史复制一份，在副本上把大工具结果换成 [e1] 指针，
再把精简后的副本转成文本给摘要模型看
```

#### 交换的代价：摘要模型看得到指针，但打不开

这里有一个能力差异必须分清：

| 谁 | 知道指针存在 | 能展开指针 |
| --- | --- | --- |
| 主 agent | ✅ | ✅ 有 `evidence` 工具 |
| 摘要模型 | ✅ | ❌ 只有一次 `complete()` 调用，不带工具 |

`compaction.ts:17` 的 import 说明了这一点：

```typescript
import { complete } from "../agents/recovery.js";
```

`complete()` 是“一次调用拿完整回复”，**没有工具循环**。摘要模型读到：

```text
[e1] get_us_closes
[cut to fit the context: ...]
```

它只能写“这一轮查过行情数据”，写不出具体数值。

**这是有意的取舍**：与其因为装不下导致摘要失败，不如丢掉细节、保住“发生过什么”。

#### 压缩前 vs 压缩后：数据不丢，线索会变弱

用户最容易误以为“压缩后还能按指针取回”。要分两种情况：

| 阶段 | 上下文里是什么 | 主 agent 能否取回 |
| --- | --- | --- |
| 裁剪后（第 8 章） | `[e1] get_us_closes` 指针 | ✅ 知道 id，能取回 |
| 压缩后（第 9 章） | 一段自然语言纪要 | ⚠️ 纪要里可能没提 `e1` |

**数据一直没删，但"去哪找"的线索会随压缩一起被摘要掉。**

*（裁剪与压缩：数据不丢，线索会变弱：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 7-4　裁剪留指针（线索强，能取回）；压缩换纪要（线索弱，可能找不到入口）；摘要模型两种情况下都打不开指针。*

这正是 `compactionPlan` 要 `keepLast` 的原因（见 9.2）：**最近一轮保持原样，指针和细节都还在**，不会被纪要吃成一句"做过一次查询"。

#### 完整的调用链

```text
第 1 轮：主 agent 调 get_us_closes → 结果 20K 字符 → 存为 e1
        ↓
       上下文超窗 → 裁成 "[e1] get_us_closes [cut...]"
        ↓
第 2 轮：主 agent 看到指针，需要细节就调 evidence("e1") → 取回 ✅
        ↓
       累积 30 轮，触发跨轮压缩（7.1 的时机）
        ↓
压缩中：transcript 里也有 "[e1] get_us_closes"，摘要模型读得到
        ↓
       摘要模型想写细节 → ❌ 它没有 evidence 工具
        ↓
       纪要里只留"做过行情查询"
        ↓
压缩后：新对话从纪要开始，e1 对应的数据仍在 store 里
        ↓
       但纪要没提 e1，主 agent 不知道去哪找 ⚠️
```

**一句话：数据永不丢，线索会变弱——裁剪留指针（线索强），压缩换纪要（线索弱）。**

#### 三层关系

```text
第 1 层  compaction        整理历史（跨轮，定期）        —— 换纪要
第 2 层  compaction 内部   借 elideOldest 让待压缩内容装进窗口  —— 换指针（仅副本）
第 3 层  budget            每次发请求前临时裁剪            —— 换指针（真上下文）
```

三层的共同点：**都在削减体积**。区别在于削减的对象和可逆性：

| 层 | 削减谁 | 可逆吗 |
| --- | --- | --- |
| compaction | 真实历史 → 纪要 | ❌ 有损，原历史只在日志里 |
| compaction 内部 | 副本 → 指针 | ✅ 副本，用完即弃 |
| budget | 真上下文 → 指针 | ✅ 可按 id 取回 |

### 7.5 决策流程

```text
上下文不够 → 看触发时机：
  两轮之间，历史已过半     → compaction：写纪要（有损，但省几万 token）
  模型调用前，这次请求超窗 → budget：换 e1 指针（无损，省几千字符）
  两者都不满足             → 什么都不做
  裁不动（全是 system/用户指令）→ failed("too much context")
```

一句话：**compaction 是定期整理房间，budget 是出门前把包里最占地方的东西换成取件码。**

---

## 八、轮内裁剪：budget.ts 怎么把工具结果换成指针

这一章讲 `budget.ts`（115 行）的实现。主循环第 210 行那句 `fitToWindow(...)` 背后就是它：**估算、挑一条裁、裁到装下为止**。

### 8.1 先看 messages 的格式

裁剪看不懂，多半是没看到数据结构。TS 版的 message 是三种形状：

```typescript
type Message =
  | { role: "user";      text: string }
  | { role: "assistant"; parts: Array<{ type: "text" | "reasoning" | "tool-call", ... }> }
  | { role: "tool";      results: Array<{ callId, name, output, evidence?, elided? }> }
```

**"最老"就是数组索引最小的那条**。时间顺序 = 数组顺序，没有额外的时间戳字段。

*（messages 数组与裁剪的选择：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-1　从索引 0 开始找，跳过最后一条 tool 消息；只替换某个结果的 output，消息本身不删。*

```text
索引 0  user        "查 QQQ 最近 60 天 RSI"        ← 不动
索引 1  assistant   "我来查" + tool-call            ← 不动
索引 2  tool        [e1] get_us_closes  3,800 字符   ← ★ 第一个被处理
索引 3  tool        [e2] get_us_closes  5,200 字符   ← 次优先
索引 4  assistant   "再查 MACD" + tool-call         ← 不动
索引 5  tool        [e3] technical_indicators       ← 可处理
索引 6  tool        [e4] 刚回来的结果               ← ✗ 跳过（模型没看过）
```

#### 一个必须先纠正的理解：不是删消息，是改字段

很多人第一反应是"把整条 tool 消息删掉"。**协议不允许**——assistant 声明的每个 `tool_call_id` 都必须有对应 result，删了整条会 400：

```text
"An assistant message with 'tool_calls' must be followed by
 tool messages responding to each tool_call_id."
```

所以裁剪动作是：**消息留着，只把里面某个 result 的 `output` 换成指针。**

```text
裁之前（一条 tool 消息，装两个结果）：
{ role: "tool", results: [
    { callId: "c1", name: "get_us_closes", evidence: "e1", output: "3,800 字符的完整表格" },
    { callId: "c2", name: "get_weather",   output: "晴，25°C" }
]}

裁之后：
{ role: "tool", results: [
    { callId: "c1", name: "get_us_closes", evidence: "e1", elided: true,
      output: "[e1] get_us_closes\n[cut to fit the context: ...]" },      ← 只改这一项
    { callId: "c2", name: "get_weather",   output: "晴，25°C" }            ← 完全没动
]}
```

**保留了什么**：`role`、`callId`、`name`、`evidence`（id）。只改 `output` 正文，加一个 `elided: true` 标记（防止下次再处理它）。

一句话：**消息占的"位"还在，内容缩成指针，随时能按 id 取回。**

### 8.2 怎么估算 token（不引入 tokenizer）

**先回答"估算是干啥的"**：它是 `fitToWindow` 的**发送前闸门**。每次调模型之前，代码必须先回答"这个请求塞得进窗口吗"——塞不进就先裁一条再发。这个判断必须发生在**发请求之前**，等模型返回就晚了：要么 provider 直接报上下文超限，要么这次调用已经白花钱。

**那为什么不能直接量？** 分三件事看：

| 想量什么 | 能不能精确量 | 原因 |
| --- | --- | --- |
| 字符数 | ✅ 能，`requestChars()` 直接算 | 字符串长度是本地确定的 |
| 这次请求的 input token | ❌ 发之前拿不到 | 只有 provider 返回 `usage.inputTokens` 才知道，而那时请求已经发出去了 |
| 这次请求的 output token | ❌ 根本不存在 | 答案还没生成，只能按 `maxOutputTokens` 预留 |

所以只能用**字符数当代理指标，估一个偏保守的 token 数**，再加上预留输出和安全余量：

```text
预计 token = 上次实测 input + 字符增量折算 + 本次预留 output + 安全余量
```

**这里有两个词特别容易记错，先钉死**：

- "上次实测 input"是 provider 回的 `usage.inputTokens`，也就是**上次请求的输入 token 数**；不是上次的 `outputTokens`（模型写了多少字）。
- "本次预留 output"取的是**这一步的 `maxOutputTokens` 上限**，不是拿上次实际输出量来加。`outputTokens` 只累计进 `usage` 用于计费和 Caps，不参与 `estimateTokens`。

也就是说，估算里根本没有"上次输出量"这一项。即使把它口语化成"上次返回的数据量"，指的也是返回体里那份**输入计费数据**，不是回答正文。

#### 输出侧："预留"是硬上限，不是预测

你这句判断基本对，但用词要换一下：**输出侧不会发生"实际超过预留"**。因为 `maxOutputTokens` 不是预测值，而是发给 provider 的硬上限：

```typescript
function outputLimit(spec, final, window) {
  const finalTokens = spec.finalOutputTokens ?? MODEL.finalOutputTokens;         // 16,384
  let limit = final
    ? Math.min(spec.maxOutputTokens ?? finalTokens, finalTokens)
    : spec.maxOutputTokens;                                                       // 默认 32,768
  if (window !== undefined) limit = Math.min(limit ?? MODEL.defaultOutputTokens, Math.floor(window / 4));
  return limit;
}
```

所以真正的上限是：

```text
普通 step = min(maxOutputTokens, window / 4)
最终回答  = min(maxOutputTokens, finalOutputTokens, window / 4)
```

provider 收到 `maxOutputTokens` 后**不会生成超过这个数的 token**。达到上限时它停下来，回一个 `finish: "length"`，也就是**截断**。换句话说：

- 输入侧：估不准，可能低估 → 需要 anchor + 增量 + 安全余量。
- 输出侧：不是估，是**设上限** → 实际输出只会 ≤ 上限，不会反过来把窗口撑爆。

#### `maxOutputTokens` 到底管的是哪一段输出

你这句"大模型输出到 agent 程序的最大量级"方向对，但边界要说准：**它管的是一次模型调用里，模型这一侧生成的内容**，不是整次 agent 运行的总字数，也不是工具执行后的输出。

```text
agent 发出请求（inputs）
    ↓
模型这一次生成：reasoning + text + tool-call 参数   ← maxOutputTokens 管这里
    ↓
agent 执行工具，拿到 tool output                    ← 不算这次 output
    ↓
下一次模型调用的输入（messages 变长）               ← 算下一次的 input
```

`streamOnce` 收到的是三类 chunk（`loop.ts:465-506`）：

| chunk 类型 | 计入 `maxOutputTokens` 吗 | 说明 |
| --- | --- | --- |
| `reasoning` | 计入 | 推理模型的思考过程先吃额度 |
| `text` | 计入 | 正文、最终答案都在这里 |
| `tool-call` | 计入 | 工具名和参数也是模型生成的 |
| `tool` 消息（工具结果） | 不计入 | 工具跑完后由 agent 追加，进入下一轮 input |

那条本地兜底注释说得更直白（`ai-sdk.ts:87-89`）：*Text, reasoning and tool arguments all count*。

所以中间步特别容易撞上限：模型写了 100 字正文 + 3 个工具调用，参数很长，这些**都算 output**；但工具返回的大表格不算，它会变成下一次请求的 input。

*（maxOutputTokens 的范围：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2D　一次模型调用一个上限；工具结果不占本次 output，但会撑大下一次 input。*

#### 截断发生在哪：provider 端，还是 agent 端？

你说"在大模型输出地方截断，还是给到 agent 再截断"——代码里**两条都有**，取决于路由：

| 路径 | 开关 | 谁截断 | 用量怎么来 |
| --- | --- | --- | --- |
| A · provider 接受上限（默认） | `sendOutputCap = true` | provider 在生成时停 | provider 返回真实 `usage.outputTokens` |
| B · provider 不接受上限 | `sendOutputCap = false` | agent 的 model adapter 在流式输出里拦 | adapter 自己按 `2 字符/token` 估一个 `lengthFinish` |

路径 A 在 `ai-sdk.ts:145-147`：把 `maxOutputTokens` 传给 `streamText()`，provider 到顶自己停。agent 只是收到 `finish: "length"`。

路径 B 在 `ai-sdk.ts:85-90, 107-115`：ChatGPT 登录路由显式设了 `sendOutputCap: false`（`chatgpt.ts:91`）。这时上限不发给 provider，而由 `AiSdkModelClient` 本地拦：

```typescript
const bound = sendOutputCap ? undefined : request.maxOutputTokens;

const allowed = (text) => {
  const room = Math.max(0, Math.floor((bound - written) * CONTEXT.charsPerToken));
  const kept = text.slice(0, room);      // 超过剩余额度的字符直接切掉
  written += kept.length / CONTEXT.charsPerToken;
  return { kept, reached: text.length >= room };
};
```

达到 bound 时，代码 `cut.abort()` 取消流，再合成一个 `lengthFinish()`：

```typescript
const lengthFinish = () => ({
  type: "finish",
  reason: "length",
  usage: { inputTokens: promptTokens, outputTokens: Math.ceil(written) },  // 估算
});
```

所以这里有个重要差别：

- 路径 A：`outputTokens` 是 provider 真值。
- 路径 B：`outputTokens` 是 adapter 用 `2 字符/token` 估的，因为 provider 没给上限也没给可信计量。

但两条路径对上层 agent 循环长得一样：都是 `finish: "length"`，都走同一套 recover 逻辑。**都不是"先完整收到一大段答案，再由 agent 事后裁掉"**——前者是 provider 生成阶段就停，后者是流式输出阶段就拦。

*（maxOutputTokens 的两种截断位置：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2E　两条截断路径；上层循环只看到 finish="length"，不关心是谁拦的。*

**那上限设低了会怎样？** 不会"超出预留"，而是"话没说完"：模型到了 `maxOutputTokens` 就停，正文被砍。这才是 `finish === "length"` 的含义。至于要不要补救，看 `recovery.ts:53-61`：

```typescript
const blank = !attempt.text.trim() && attempt.calls === 0;
const cut = attempt.finish === "length" && attempt.calls === 0
            && (blank || allowed.unseen === true);

if (!blank && !cut) return done;                    // 有文字，哪怕被截，也收下
if (cut) return regenerate with min(outputTokens * 2, outputCeiling);
```

| 截断场景 | `calls` | `unseen` | 会不会重试 |
| --- | --- | --- | --- |
| 流式 agent step 写出了一部分文字就被截 | 0 | false | **不重试**，保留已生成部分 + 发 `answerCut` 提示（`loop.ts:314-320`） |
| 流式 agent step 一个字都没写，reasoning 吃光预算 | 0 | false | `blank=true`；只有 `outputTokens < outputCeiling` 才翻倍重试 |
| 摘要 / lesson（`complete()`，`unseen=true`）被截 | 0 | true | 翻倍重试一次 |

注意这里有个反直觉的默认值：普通 step 的 `maxOutputTokens` 是 **32,768**，而 `outputCeiling` 取 `min(finalOutputTokens, window/4)`，默认 final 是 **16,384**。所以在默认配置下 `outputTokens >= outputCeiling`，连"空输出"都不会翻倍重试；只有显式把 step 的 `maxOutputTokens` 配到 16,384 以下，空输出才有翻倍空间。

*（输出侧是硬上限，截断不等于上下文超长：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2C　预留输出是发给 provider 的硬上限；达到上限只是截断，不是上下文超长。*

所以你那句"除非 maxOutput 设得低，模型输出截断"是对的；补一句：**截断不是超窗，输出侧也不会反向撑爆预留**。真正让 provider 报 context 超长的，是输入侧估少了。

不用 tokenizer 的原因也很实际：tokenizer 是按模型/供应商走的，引入它等于绑定一家 provider 的分词规则；数字表格的切分又特别密，自己算容易低估。这个项目选择用**上次实测做锚点，只估增量**，既不需要额外依赖，也比从零硬算准。

```typescript
requestChars = system.length + JSON.stringify(messages).length + JSON.stringify(tools).length
```

换算规则：

```typescript
export function estimateTokens(chars, maxOutputTokens, last?: Measured) {
  const change = last ? chars - last.chars : 0;
  const input = last
    ? last.inputTokens
      + (change >= 0 ? Math.ceil(change / CONTEXT.charsPerToken)          // 新增：2 字符/token
                     : -Math.floor(-change / CONTEXT.savedCharsPerToken))  // 裁掉：更宽松的比率
    : Math.ceil(chars / CONTEXT.charsPerToken);                            // 首次无锚点，硬算
  return input + maxOutputTokens + CONTEXT.marginTokens;
}
```

| 做法 | 原因 |
|---|---|
| 上次实测 + 增量 | token 绝对值难估（行情数据全是数字表格），**增量好估** |
| `charsPerToken = 2` | 注释：*market data tokenizes densely: digits and tables*。英文一般 4，数字表格约 2，**取保守值防超限** |
| 裁掉的按不同比率扣 | 删掉的多是数字表格，同一比率会高估节省量 |

**锚点从哪来**：上一次**模型调用**返回后，`loop.ts:247` 把 provider 实测的 `result.usage.inputTokens` 和那次请求的字符数打包成 `measured = { inputTokens, chars }`。下次请求的字符数本地能精确算，两者相减就是增量。

**具体算一遍**：

```text
上次实测：input = 80,000 token，当时 chars = 160,000
本次请求：chars = 170,000 → 增量 10,000 字符
新增折算：10,000 / 2 = +5,000 token
预留输出：maxOutputTokens = 4,000
安全余量：marginTokens = 2,048

预计 = 80,000 + 5,000 + 4,000 + 2,048 = 91,048 token
窗口 100K → 装得下，直接发

若本次 chars = 210,000 → 增量 50,000 → +25,000
预计 = 111,048 > 100K → 先裁一条工具结果，再算一遍
```

注意这里的"保守"是双向的：**新增按 2 字符/token 算（高估用量），裁掉按 4 字符/token 扣（低估节省）**。宁可多裁一条，也不要在发送后才发现超限。

#### 先纠正口径："上次 / 下一次"是模型步，不是工具调用

"按照上次返回的数据量算下一次"这句话很容易听成"拿上一个工具的输出量，去算下一个工具"。**不是这个意思。**

| 词 | 在这里指什么 | 不是指什么 |
| --- | --- | --- |
| 上次 | 上一次 `streamStep()` 模型请求 | 上一次工具调用 |
| 返回的数据量 | provider 在响应里回的 `usage.inputTokens`，也就是**那次模型请求的真实输入 token 数** | 工具 `output` 的字符数 |
| 下一次 | 同一个 `runAgent()` 里，工具结果追加进 `messages` 后的下一次模型请求 | 下一次工具调用 |

工具只做一件事：把结果追加进 `messages`。下一次请求把这些新消息一起 `JSON.stringify`，**总字符数**从 `chars1` 变成 `chars2`，差出来的 `chars2 - chars1` 就是增量。公式不认工具名，也不按工具配对：

- 同一个工具连跑两次：只看它俩输出加起来的字符数。
- 三个不同工具各跑一次：也只看三个输出加起来的字符数。
- 一轮里没有工具调用：只要模型自己多了几段文字，`chars` 照样变，照样能算增量。

所以问题不是"同一个工具还是不同工具"，而是**两次模型请求之间，整包请求多了多少字符**。`tools` 数组也在这包字符里，只是同一个 run 里工具清单通常不变，增量主要来自 `messages`。

还有个范围要说清楚：`measured` 是 `runAgent()` 里的局部变量（`loop.ts:183`），**每次 `runAgent()` 从 `undefined` 开始**。也就是说，这套滚动只在**同一个问题的一次 agent 运行**里生效；换一个用户轮次、换一个子 agent，锚点都重新来，第一步只能用 `chars / 2` 粗估。上下文超限重试时也会把锚点清掉（`loop.ts:256`），因为窗口已经变了。

*（token 估算按模型步滚动，不按工具调用配对：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2A　比较的是第 N 次和第 N+1 次模型请求；工具只是让消息变长的原因，不是估算的单位。*

#### 从头走一遍：锚点和增量到底怎么滚动

最容易混的是**时间方向**：估算永远发生在**下一次模型请求发送前**，而实测值来自**上一次模型请求返回后**。

| 时刻 | 发生了什么 | chars | provider 回的 input token | 我们的估算 |
| --- | --- | --- | --- | --- |
| 第 1 次发送前 | 没有锚点 | 96,600 | 还不知道 | `96,600/2 + 4,000 + 2,048 = 54,348` |
| 第 1 次返回后 | 拿到实测 | 96,600 | **48,300** | 记住锚点 `(48,300 token, 96,600 字符)` |
| 第 2 次发送前 | 工具结果加了 6,000 字符 | 102,600 | 还不知道 | `48,300 + (102,600−96,600)/2 + 4,000 + 2,048 = 57,348` |
| 第 2 次返回后 | 更新锚点 | 102,600 | 51,100 | 新锚点 `(51,100, 102,600)` |

三个要点：

1. **`last.chars` 是上一次的**，不是本次；本次的 `chars` 本地现算。
2. **只折算差值**：本次比上次多 6,000 字符，就按 `2 字符/token` 补 `3,000 token`；如果裁掉 10,000 字符，按 `4 字符/token` 只扣 `2,500 token`。
3. **每轮返回后锚点前移**：用 provider 的实测值修正系统偏差，避免一直用粗糙的 `字符/2` 绝对估算。

所以它不是"猜一个魔法数字"，而是：**拿一次真值当基准，之后只对变化量做保守折算，再用真值不断校准基准。**

### 8.3 哪些结果允许裁（`elidable`，51-58）

```typescript
function elidable(result) {
  return Boolean(result.evidence)          // ① 有 id，裁了能按 id 取回
      && result.name !== AGENT_TOOL        // ② 不是子 agent 的报告（那是结论，不是原料）
      && !result.elided                    // ③ 没裁过
      && result.output.length >= CONTEXT.minElidedChars;  // ④ 够长，裁了才省得下东西
}
```

**条件 ① 就是"可恢复性优先"**：只有能按 id 回取的结果才敢裁。

#### 为什么只裁 tool，不裁 assistant

这里最容易得出错误结论。先说清楚：**技术上完全可以裁 assistant，只要保留 `tool-call` 的 `callId`，配对就不会断。**

`AssistantPart` 有三类：

```typescript
| { type: "text"; text: string; replay?: Replay }
| { type: "reasoning"; text: string; replay?: Replay }
| ({ type: "tool-call" } & ToolCall)        // ← callId 在这里
```

只把 `text` 截短、把 `tool-call` 原样留着，协议依然合法。**"改 assistant 就会破坏配对"是错的。**

那为什么实际不裁它？三条现实理由：

| 理由 | 说明 |
| --- | --- |
| **太短，不划算** | assistant 一段说明通常几百字符；一次 250 日 K 线序列两万以上。裁掉三十条 assistant 还不如裁一条 K 线 |
| **没有 evidence id** | 条件 ① 过不了。tool 结果裁了能按 `e1` 取回，assistant 的话裁了就真没了 |
| **reasoning 可能要留** | 某些推理模型（`keepsReasoning === "conversation"`）必须回传推理，删了接不上 |

再看 `elidable` 的第 ④ 条：

```typescript
result.output.length >= CONTEXT.minElidedChars   // 400 字符
```

**低于 400 字符的结果不值得裁**——改动成本（清 replay、缓存失效）高于收益。assistant 的文本大多在这个阈值之下，连门槛都进不了。

所以准确的说法是：

```text
不是"不能裁 assistant"
而是"assistant 不适合用换指针这种方式裁"——
它太短、没有 id、可能带必需推理，收益成本比不成立
```

**对照另一种流派**：LangGraph 的 `trimMessages` 就是按 role 边界整条丢弃，user / assistant / tool 都可能被删。但那不是"换指针"，是**真删除、不可回取**。两种策略的本质差别：

```text
本仓库：改内容 → 可回取 → 只能用在有 id 的 tool 上
LangGraph：删整条 → 不可回取 → 任何 role 都能删
```

### 8.4 裁成什么样（`setAside`，61-68）

```text
[e12] get_us_closes
[cut to fit the context: evidence shows it again by its id, and references to it still work]
```

保留三样：**证据 id**（模型能引用、能用 evidence 工具取回）、**工具名**（知道这是次行情查询）、**首行**（工具名、参数、截止日期一应俱全）。丢掉正文几千字符。

这是"**卸载**"不是"删除"——位置还在，内容可回取。

#### 首行到底是什么：不是表头，是整行的"取数说明"

`setAside` 只做一件事：

```typescript
const head = result.output.split("\n", 1)[0] ?? "";
```

取 `output` 的**第一行**。而这一行由 `render.ts:35-39` 的 `head` 数组生成：

```typescript
const head = [
  `${id ? `[${id}] ` : ""}${result.tool}${result.label ? ` ${result.label}` : ""}${about.length ? ` (${about.join("; ")})` : ""}`,  // ← 第 1 行
  message("data.source", { source: sourceOf(provenance) }),   // ← 第 2 行：数据来源
  ...(provenance.notes ?? []),                                 // ← 之后：备注
];
```

第一行展开后长这样（真实日志）：

```text
[e2] price_history QQQ 1y (as of Monday 2026-12-07; reference its data as {"ref":"e2","path":"<field>"})
```

拆开看是四样东西：

| 片段 | 含义 |
| --- | --- |
| `[e2]` | 证据 id，也是回取的凭据 |
| `price_history` | 工具名 |
| `QQQ 1y` | 参数 label，知道查了什么标的、什么周期 |
| `(as of ...; reference its data as ...)` | 数据截止日期 + 引用语法提示 |

**所以"首行"保留的不是列名表头，而是"这次取数取的是什么、到哪天为止"。**

裁完之后模型看到：

```text
[e2] price_history QQQ 1y (as of Monday 2026-12-07; reference its data as {"ref":"e2","path":"<field>"})
[cut to fit the context: evidence shows it again by its id, and references to it still work]
```

它据此能回答三个问题：

```text
查了什么？       QQQ 一年日线
数据到哪天？     2026-12-07
要不要重取？     不用，按 e2 取回就行
```

**没有这一行，模型可能重复调一次工具**，因为它不知道之前已经取过、更不知道数据停在哪天。

#### `head` 的两种取值：兜底分支几乎走不到

```typescript
output: `${head.startsWith(`[${result.evidence}]`) ? head : `[${result.evidence}] ${result.name}`}\n${CUT}`
```

| 情况 | 结果 | 何时发生 |
| --- | --- | --- |
| 首行以 `[e2]` 开头 | 完整保留首行 | **实际路径**（`renderResult` 已经把 id 放在首位） |
| 首行不以 id 开头 | 回退成 `[e2] 工具名` | 极少数异常形态 |

**常见误解**：以为这里会走到兜底、只剩工具名。实际上 `renderResult` 生成的首行本来就带 `[eN]` 前缀，所以走的是第一个分支，首行完整保留。

#### 配对靠 `callId`，不靠内容

裁 tool 之所以安全，原因在这里：

```typescript
function setAside(result: Result): Result {
  return {
    ...result,                    // ← 展开所有字段：callId / name / evidence 全保留
    output: `[${result.evidence}] ${result.name}\n${CUT}`,   // ← 只覆盖这一个
    elided: true,
  };
}
```

前后对比：

```typescript
// 裁之前
{ callId: "c1", name: "get_us_closes", evidence: "e1", output: "3,800 字符的完整表格" }

// 裁之后
{ callId: "c1", name: "get_us_closes", evidence: "e1", elided: true,
  output: "[e1] get_us_closes\n[cut to fit the context: ...]" }
```

`callId` 没动、`name` 没动、`evidence` 没动，**只有 `output` 从长变短**。从 provider 看，这就是同一条消息，只是内容少了。

#### 配对的单向性：谁是声明方，谁是应答方

```text
assistant: tool-call(callId=c1)   ← 声明"我要调 c1"
        ↓
tool:      callId=c1              ← 应答"c1 的结果在这"
```

**tool 消息是被动应答方**，它只说"我回应的是 c1"，不要求别的。

正因为配对靠 `callId`，两种破坏方式是对称的：

| 操作 | 后果 |
| --- | --- |
| 删掉整条 tool 消息 | assistant 声明了 c1，没人应答 → provider 400 |
| 删掉 assistant 的 `tool-call` | tool 应答了 c1，没人声明 → provider 400 |
| **只改 tool 的 `output`** | ✅ 结构完好，`callId` 还在 |
| **只改 assistant 的 `text`** | ✅ 结构完好，`tool-call` 还在 |

**结论：破坏配对的不是"动了哪一侧"，而是"动了 `callId`"**。`setAside` 之所以安全，是因为它一个字都没碰 `callId`。

### 8.5 处理哪一条（`elideOldest`，76-94）

```typescript
const lastTool = messages.findLastIndex((m) => m.role === "tool");   // 标记最后一条 tool 消息

for (const [index, message] of messages.entries()) {
  if (message.role !== "tool" || index === lastTool) continue;       // ← 整条跳过
  const at = message.results.findIndex(elidable);                    // 在这条消息的多个结果里找一个
  if (at < 0) continue;                                              // 这条里没有可处理的，换下一条
  // …只替换 results[at] 的 output，消息本身不动
  return JSON.stringify(result.output).length - JSON.stringify(note).length;   // 返回省下的字符
}
return 0;                                                            // 全都处理过了
```

**三个关键决定**：

1. **从索引 0 正序遍历** → 对应"时间衰减"启发式，越老的越先处理
2. **`lastTool` 跳过的是整条消息**（不是某个结果）→ 模型还没看过这条消息里的任何结果
3. **`if (at < 0) continue`** → 这条消息里没有合格的结果（比如全是子 agent 报告），就换下一条，不是直接放弃

**注意 `at` 和 `index` 的区别**：

```text
index  指第几条消息（messages[index]）
at     指这条消息里第几个结果（message.results[at]）
```

只有 `results[at]` 被替换，`messages[index]` 这一项连同其他 results 全部保留。

#### 为什么一定要跳过最后一条 tool 消息

注释写得很直白：

> Replace the oldest elidable result (**the last tool message excepted, which the model has not seen**)

**因为模型还没看过它。**时序是这样的：

```text
第 N 步：模型说"要调工具"
        ↓
        工具执行，结果 push 成最后一条 tool 消息
        ↓
第 N+1 步发送前：fitToWindow 检查
```

如果这时把最后一条 tool 裁成 `[e1]` 指针，模型下一步收到的是：

```text
[e1] get_us_closes
[cut to fit the context: ...]
```

**它刚请求的数据，一条都没看到，只看到一个指针。**想用数据就得再调一次 `evidence("e1")`——白白多花一步。

更糟的是会形成恶性循环：

```text
模型重新取回 → 结果又变成新的最后一条 tool → 又可能被裁
```

所以这条保护是必要的：**最后一次调用的结果必须完整地让模型看到一次**，之后的步骤才可以裁。

**注意跳过的是整条消息，不是单个结果**：一条 tool 消息里可能装多个并发调用的结果，`index === lastTool` 让这些结果全部受保护。

### 8.6 改历史会连带失效的缓存（88-90）

```typescript
for (let later = index + 1; later < messages.length; later++) {
  messages[later] = withoutReplay(messages[later], { keepReasoning });
}
```

处理掉一个结果后，**把它之后所有消息的 replay 数据清空**。注释：*it was signed over the history before it, which has changed*。

provider 的 prompt caching / reasoning replay 是按**历史前缀**签名的。改了索引 2 里某个结果的内容，索引 3 之后全部失效——不清掉会报错。

**这就是"改历史"的真实成本：不是改一条，是它后面全作废。** 所以能少处理就少处理。

#### assistant 在这里被动了一处：清 reasoning 和 replay

这是"assistant 完全没动"之外的一个例外，需要说清楚。

`withoutReplay` 只对 assistant 生效（`model.ts:59`）：

```typescript
export function withoutReplay(message: Message, { keepReasoning = false } = {}): Message {
  if (message.role !== "assistant") return message;    // ← tool / user 原样返回
  return {
    role: "assistant",
    parts: message.parts
      .filter((part) => keepReasoning || part.type !== "reasoning")   // 去推理
      .map((part) => {
        if (!part.replay) return part;
        const { replay: _, ...rest } = part;
        return rest;                                                  // 去签名
      }),
  };
}
```

所以被裁位置之后的 assistant 消息，变化是：

| 字段 | 会被删吗 |
| --- | --- |
| `text` 正文 | ❌ 保留 |
| `tool-call` 及其 `callId` | ❌ 保留 |
| `reasoning` 推理 | ✅ 删（除非 `keepReasoning`） |
| `replay` provider 签名 | ✅ 删 |

**正文和调用声明都不动，删的是推理过程和签名。**

为什么必须删：provider 对整段历史前缀签名，前面内容一变，后面所有签名都对不上。留着反而会校验失败。

#### 三种角色，三种命运

把这一节的规则收拢成一张表：

| 角色 | 内容会被改吗 | 结构会被破坏吗 |
| --- | --- | --- |
| user | ❌ 完全不碰 | ❌ 不会 |
| assistant | ⚠️ 只删 reasoning / replay，正文和 tool-call 保留 | ❌ 不会（`callId` 在） |
| tool | ✅ `output` 换成指针，`callId` / `name` / `evidence` 全保留 | ❌ 不会（`callId` 在） |

**关键认知：破坏配对的从来不是"动了哪一侧"，而是"动了 `callId`"。**

### 8.7 裁到装下为止（`fitToWindow`，100-114）

```typescript
let elided = 0;
while (estimateTokens(requestChars(system, messages, tools), maxOutputTokens, last) > window) {
  if (elideOldest(messages, options) === 0) return undefined;   // 裁不动了
  elided++;
}
return elided;
```

#### 先澄清一个容易混的点：每步都"检查"，不等于每步都"改"

```text
每步都检查：是（每次模型调用前都调 fitToWindow 算 token）
每步都改：  不是（while 条件不成立就一次都不执行）
```

一次典型任务的实际表现：

```text
10 步任务，窗口 128K
  第 1~8 步  估计 20K→120K  → 都装得下 → 一条都不裁
  第 9 步    估计 135K      → 装不下 → 裁 2 条 → 降到 118K
结果：检查 10 次，只裁 1 次
```

**为什么这样设计**：检查的成本是"算字符数 + 一次比较"（微秒级），改动的成本是"改内容 + 清后面所有 replay + 下次缓存失效"（昂贵）。差几个数量级，所以**该频繁检查、极少改动**。

**三个"少改"的体现**：

```text
① 只在超出时才改          while 条件不成立直接返回 0
② 改到刚好够用就停        while 一旦装得下立刻退出，不多裁
③ 优先用无损方式          换成指针而非删内容（8.4）
```

**裁不动怎么办**：返回 `undefined`，上层（`loop.ts:211`）直接失败：

```typescript
return end("failed", "", { kind: "context", message: message("run.tooMuchContext") });
```

所有可裁的都裁完还超窗口 → 说明 system prompt + 对话本身太长，单轮内无解，只能靠第九章的跨轮摘要。

#### 一个更根本的边界：`messages` 可以超窗，只要不发送

前面说"每步都检查、极少改"，容易让人以为**任何时候都必须让 `messages` 不超过窗口**。不是的。

**窗口约束的是"一次发送"，不是"一个变量"。**

| 对象 | 受 context window 限制吗 |
| --- | --- |
| 发给模型的请求（system + messages + tools） | **受** |
| 本地 `messages` 数组 | 不受，理论上可以无限大 |
| 落盘的会话日志 | 不受，只受磁盘 |
| `answerOf` 从 messages 里挑答案 | 不受，只读文本 |
| evidence store 里的原始数据 | 不受 |

`context window` 是**对话窗口**，不是内存上限。它管的是每一次跟模型交谈能带多少，不管 agent 自己的笔记本有多厚。

**代码里能直接看到这一点**：工具结果追加时没有任何窗口检查。

```typescript
messages.push({ role: "assistant", parts: result.parts });
const { results, ends } = await runCalls(result.calls, ...);
messages.push({ role: "tool", results });     // ← 追加完，不检查，直接进下一轮
```

窗口检查只有一处，在**循环开头、发请求之前**（`loop.ts:205-226`）。所以：

```text
追加消息  → 不判断
下一轮开头（要发了）→ 才判断 → 超了就裁
```

**如果这一轮之后直接 return（不再发请求），超窗也就不存在了。**不发就不用管它装不装得下。

#### 那"结果很大"到底会不会出问题

把三件事分开看，就不会混：

```text
① 单条结果太大      → 工具层 budget 截断，发生在结果产生时
② messages 总和超窗  → 下一次发送前 fitToWindow 裁
③ 不再发送请求       → ①②都触发不了，messages 大就大着
```

逐条对应：

| 追问 | 答案 |
| --- | --- |
| 工具返回一个巨大结果，会立刻裁吗 | 不会。只在单条超过 `budget` 时由工具层截断 |
| 加进去之后 messages 超窗了怎么办 | 不怎么办，等下一次发送前才处理 |
| 如果接下来不再发请求呢 | 那就永远不裁，超窗没有任何后果 |
| 任务结束得早，几条大结果还在上下文里 | 正常现象，说明从没触发过裁剪 |

**最后一行在日志里能直接看到**：早期步骤的完整表格可能还在，中间某条反而变成 `[e1]` 指针——被裁的不是最大的，是**超窗那一刻最老的**。

#### 为什么不是"追加时就裁"

三个理由，缺一个这个设计都不成立：

**① 那一刻判断不了**

追加时不知道下一步要不要发请求、要发什么。只有到发送前，请求形状（messages + 是否追加 `WRAP_UP` + tools）才确定。提前裁可能白裁。

**② 改动很贵**

`elideOldest` 会清掉之后所有 replay 缓存（8.6）。频繁改就是频繁失效。检查是微秒级，改动是"改内容 + 清缓存"。

**③ 有些内容根本用不上**

任务结束得早，那些巨大工具结果**从来没被发送过**。裁它纯粹浪费。

所以设计是**按需整理桌面**，不是**随时保持整洁**：

```text
messages 是工作台，该记的都记上
窗口是"一次能搬多少"的限制
只在"要搬"那一刻才整理
```

这个思路不只适用于上下文。同一个道理：限流在提交前预检而不是每次请求扣减、连接池在获取连接时才检查而不是每次查询、缓存淘汰在读取未命中时才做而不是写入时同步清理——**约束只在真正使用资源的那一刻生效，平时允许超标。**


#### 估算失准：provider 真说 context 超了，怎么办

先分清两种"超出"，它们不是一回事：

| 情况 | 谁报的 | 发生在什么时候 | 代码怎么处理 |
| --- | --- | --- | --- |
| 估算超窗 | 本地 `fitToWindow` | **发请求前** | `elideOldest` 循环裁，装下再发 |
| provider 上下文超限 | `error.kind === "context"` | **请求发出后** | 裁一条 + 窗口打八折 + 清锚点 + 同一步重试**一次** |
| 输出被截断 | `finish === "length"` | 模型回应生成后 | 分情况：普通 agent step 有文字就接受 + 提示；空输出且未到上限才翻倍重试；摘要类 `unseen` 可翻倍重试。**不裁 context** |

第二条路径的代码在 `loop.ts:252-259`：

```typescript
if (result.compact && window !== undefined) {
  contextRetried = true;
  if (elideOldest(messages, keeping) > 0) {
    window = Math.floor(window * CONTEXT.retryWindowShare);   // 0.8
    measured = undefined;                                     // 旧锚点不可信了
    step--;                                                   // for 循环 ++ 后回到同一步
    continue;
  }
}
```

四个细节：

1. **失败那一步的输出没有写进 `messages`**。错误分支在 `messages.push(...)` 之前就 `continue` 了；只有 usage 被累计进 `usage`。所以不存在"先把超长输出写进 context 再裁"。
2. **`compact` 这个名字容易误导**：这里的动作是 `elideOldest` 裁一条旧工具结果，不是第九章的跨轮摘要。`recovery.ts:50` 只是把这个错误标记成"需要让上下文变小"。
3. **只重试一次**：`contextRetried` 作为 `compacted` 传给 `streamStep`，已经做过一次后 `recover()` 不会再返回 `compact`。
4. **没有东西可裁就直接失败**：`elideOldest` 返回 0 时落到错误分支，返回 `failed(context)`。

*（context 超出的两条路径：发送前闸门与发送后兜底：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2B　"估算超窗"在发送前裁；"provider 真报 context"在发送后裁一条并重试一次。失败响应不进 messages。*

### 8.8 指针背后的数据存在哪、怎么取回

前面说"output 换成 `[e1] ... [cut]` 指针"，那 **e1 指向的数据到底在哪**？

*（证据的生命周期：先记账，后瘦身：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-2　写入发生在结果产生时，裁剪只改上下文文本，磁盘零写入。*

#### 写入时机：不是裁剪时，是结果产生时

```text
❌ 上下文满了 → 清除 → 这时才写文件
✅ 工具返回结果 → 立刻 publish（分配 id + 落盘 + 存内存）
                 可能几十轮之后
                 上下文满了 → 只改上下文里的文本，磁盘零写入
```

代码证据（`evidence-store.ts:127`）：

```typescript
publish: (draft) => {
    const record = { id: `e${this.next++}`, ... };      // 分配 id
    this.records.set(record.id, record);                 // 存内存 Map
    if (kept) this.keep?.(record.id, record.payload);     // 写本地目录
    else this.written += bytes;                           // 计入会话文件
    this.sink?.(evidenceRows(record));                    // ← 写进会话 .jsonl
    return record;
}
```

而裁剪那边（`budget.ts:61` 的 `setAside`）**只改内存里的字符串，没有任何文件 IO**。

**为什么必须提前写**：① 裁剪是发请求前的紧急处理，不该再做磁盘 IO；② 写在 publish 里，崩了不丢；③ 回答里每个 `e12` 都指向早就存在的记录，不是"被裁了才建"。

#### 存在哪：两条路径

```typescript
const kept = !this.syncs(draft)
          || bytes > EVIDENCE.recordBytes
          || this.written + bytes > EVIDENCE.sessionBytes;
```

| 路径 | 条件 | 位置 | 换台设备能取回 |
|---|---|---|---|
| **A 内联** | 可同步、不超单条限制、不超会话总额 | session `.jsonl`（超长则拆 `evidence.part` 多行） | ✅ 能 |
| **B 外置** | 不可同步 / 太大 / 额度用完 | 本地 `<id>.local` 文件，记录标 `local_only` | ❌ 不能，只剩 preview |

**`syncs()` 判断能不能上云**：要求 `provenance.syncs === true`，且它依赖的每个上游记录也不是 `local_only`——因为金融数据有授权限制，有些只允许留本机。

#### 怎么取回：`evidence` 工具

```json
{"name": "evidence", "arguments": {"id": "e1"}}                 // 取全部
{"name": "evidence", "arguments": {"id": "e1", "path": "closes[-1]"}}  // 只取一段，省 token
```

`evidence.get(id)` 查的是 `EvidenceStore` 里的 `Map<string, EvidenceRecord>`，**resume 时从磁盘重建**。`local_only` 的兜底：取不回时不静默失败，而是把 `preview` 还给模型——让它知道"有这条记录，但完整数据拿不到"。

### 8.9 企业级怎么改造

*（企业级改造：取回要多一道校验与审计：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 8-3　机制一样（id + 外置 + 按需取回），差别在"取"这一步加了三关。*

| 维度 | TradingAgents（单机研究工具） | 企业 agent |
|---|---|---|
| 存储 | 本地 `.jsonl` + 外置文件 | Postgres（元数据）+ S3/OSS（payload）+ Redis（热） |
| 隔离 | 单用户，无需隔离 | `tenant_id` 前缀 + 数据库 RLS + 对象 ACL |
| 取回 | 按 id 直接返回 | id + **tenant 校验 + 文档 ACL + 审计日志** |
| 保留 | 手动删 | TTL + 合规保留期 + 软删除 |
| 单位 | agent 内的一个类 | 独立服务，多 agent 共用 |

**取回的三关，缺一就是事故**：

```text
① tenant_id 匹配   少它 → A 租户传 B 租户的 id，直接读到别人数据（水平越权）
② 文档级 ACL       少它 → 同租户普通员工取到只给管理层的薪酬报告
③ 审计日志         少它 → 金融/医疗合规过不了（要能答"谁何时为哪次回答取了什么"）
```

一句话：**单机版指针是为了省 token；企业版指针同时是权限边界和审计锚点。**

### 8.10 一句话

```text
动作：不是删消息，是把某个 result 的 output 换成指针（消息结构必须完整，否则 400）
估算：上次实测 + 增量，2 字符/token（保守）
挑谁：最老的、有 evidence id、非子 agent 报告、够长、没处理过的
跳过：最后一条 tool 消息（模型还没看）
结果：id + 工具名 + 首行 + 指针说明
取回：数据在结果产生时就落盘了，按 id 查内存 Map（resume 从磁盘重建）
代价：它之后的 replay 缓存全部失效
兜底：全都处理完还装不下 → failed("too much context")
```

---

## 九、跨轮压缩：compaction.ts 怎么写纪要

这一章讲 `compaction.ts`（194 行）。它解决的是第七章里 budget 解决不了的问题：**历史跨轮累积太长，不是一次请求超窗，而是整个对话快装不下了。**

做法：**把老轮次交给模型写一段"会议纪要"，用纪要替换老轮次。**

```text
【压之前】30 轮完整，20 万 token，窗口只有 16 万
【压之后】1 条纪要（几千 token）+ 最近 1 轮完整 + 后续新轮次
```

### 9.1 为什么要按"轮"划分

`turnsOf`（31-38）：

```typescript
export function turnsOf(history: readonly Message[]): Message[][] {
  const turns: Message[][] = [];
  for (const message of history) {
    if (message.role === "user" || !turns.length) turns.push([message]);
    else turns.at(-1)?.push(message);
  }
  return turns;
}
```

**规则：遇到 `user` 消息就开新轮**，其余消息归入当前轮。

**为什么不按"条"切**——拆开会造成两种事故：

```text
只留 user，删掉 assistant/tool：
  模型看到"查 QQQ 回撤"，但没看到回答
  → 以为这个问题还没被回答，重新查一遍（重复劳动）

只留 assistant，删掉 user：
  "QQQ 回撤 8.3%（e1）"
  → 不知道这是回答谁的什么问题
```

**丢掉半轮 = 制造"未完成感"或"失忆感"。** 还有个技术原因：压缩后必须保证 user/assistant **严格交替**，按轮切才能保证切完结构合法。

### 9.2 决策：压哪些、留哪些（`compactionPlan`，45-59）

这题考**阈值的合理性**。答"超了就压"是及格，"为什么是一半"才是加分。

```typescript
export function compactionPlan(history, question, window, measured?) {
  // ① 门槛：历史 + 新问题 是否超过窗口一半
  if (!history.length || (measured ?? tokens(history)) + tokens(question) <= window / 2) return undefined;

  const turns = turnsOf(history);
  const last = turns.at(-1) ?? [];
  // ② 最后一轮如果够小，就留着不压
  const keepLast = turns.length > 1 && tokens(last) <= window / 4;

  return {
    summarize: (keepLast ? turns.slice(0, -1) : turns).flat(),
    keep: keepLast ? last : [],
  };
}
```

三个阈值：

| 阈值 | 值 | 作用 |
|---|---|---|
| 触发线 | `window / 2` | 超过半个窗口才动手——**不等满，因为 context rot 在满之前就开始** |
| 保留线 | `window / 4` | 最后一轮小于 1/4 才保留原样 |
| 兜底 | 最后一轮自己就超 1/4 | 连它一起压（`keepLast = false`） |

`turns.length > 1` 是必要条件——只有一轮时压完就空了。

### 9.3 准备材料：要压的内容也可能装不下（`transcriptFor`，72-88）

这段容易被跳过，但它解决一个真实矛盾：**要压缩历史，但历史本身塞不进摘要模型的窗口。**

```typescript
export function transcriptFor(messages, window): string {
  const copy = structuredClone(messages);          // 深拷贝，不污染真实历史

  const budget = Math.max(0,
    (window - summaryTokens(window) - CONTEXT.marginTokens) * CONTEXT.charsPerToken
    - COMPACTION_INSTRUCTIONS.length - COMPACTION_SYSTEM.length
    - CONTEXT.transcriptSlackChars);

  let text = render(copy);

  // 三步降级，一步比一步狠
  while (text.length > budget && elideOldest(copy) > 0) text = render(copy);            // ① 卸载工具结果
  while (text.length > budget && shortenLongest(copy, text.length - budget)) text = render(copy);  // ② 砍长文本中间
  if (text.length <= budget) return text;

  // ③ 整段砍中间，保留头尾
  const marker = "\n[… part of the conversation left out to fit …]\n";
  const half = Math.max(0, Math.floor((budget - marker.length) / 2));
  return `${text.slice(0, half)}${marker}${text.slice(text.length - half)}`;
}
```

三步对应：

```text
① elideOldest     把老工具结果换成 id 指针（无损，复用 budget.ts —— 见 7.4）
② shortenLongest  把最长文本从中间砍掉，保留首尾（最多砍一半）
③ 整段砍中间      保头（背景）和尾（最新），中间丢弃（最狠）
```

**为什么都保留首尾**：开头通常是主题句，结尾通常是结论，中间才是细节。

#### 三步各自损失了什么

顺序不是随便排的：**先无损、再有损、最后最狠**。能用指针解决就不截断文本。

| 步 | 手段 | 摘要模型还能看到什么 | 损失程度 |
| --- | --- | --- | --- |
| ① | 大工具结果 → `[e1] x` 指针 | “这里查过 x”，但看不到数据 | 数值丢失，事件保留 |
| ② | 最长文本中间截断 | 首尾都在，中间没了 | 内容变短，结构保留 |
| ③ | 整段掐掉中间 | 只有开头和结尾 | 中间整段消失 |

**第 ① 步的“无损”要加限定**：对主 agent 无损（能按 id 取回），对摘要模型仍然有损（它没有 `evidence` 工具，打不开指针）。

这句很容易读成“换了指针就没事了”，实际是：

```text
换指针 = 保住"发生过什么"
丢掉  = "具体是多少"
```

所以压缩后的纪要适合写“这一轮查了行情和宏观”，不适合写“20 日线 659.17”——那些数值在指针背后，摘要模型看不到。

#### `copy` 是关键

```typescript
const copy = structuredClone(messages);
```

全程只动 `copy`。原历史、会话日志、evidence store 都不受影响。

**验证方法**：压缩后翻 `sessions/<id>.jsonl`，被“卸载”的那个工具结果完整内容还在里面。压缩只改变了“下一轮从什么开始”，没改变“历史记录是什么”。

### 9.4 渲染成 JSON lines：防注入的第一道（`render`，128-149）

```typescript
function render(messages): string {
  return messages.flatMap((message): Line[] => {
    if (message.role === "user") return [{ role: "user", text: message.text }];
    if (message.role === "tool")
      return message.results.map((r) => ({ role: "tool result", tool: r.name, text: r.output }));
    return message.parts.flatMap((part): Line[] => {
      if (part.type === "text") return [{ role: "assistant", text: part.text }];
      if (part.type !== "tool-call") return [];
      const args = JSON.stringify(part.args);
      return [{ role: "assistant tool call", tool: part.name,
                args: args.length > CONTEXT.argumentChars ? `${args.slice(0, ...)}…` : args }];
    });
  }).map((line) => JSON.stringify(line)).join("\n");
}
```

注释说明：

> *One JSON line per message part: what each says is quoted, so no text can pose as another role.*

**一行一条 + JSON 转义**，文本内容就无法伪装成另一个 role。这跟摘要 prompt 里那句 `Only lines with role "user" are the user's words` 配套——**压缩时防一次，插入时再标一次**。

### 9.5 执行：调模型写摘要（`compact`，157-194）

```typescript
const signal = AbortSignal.any([cancel, AbortSignal.timeout(CONTEXT.summaryMs)]);
const prompt = compactionPrompt(transcriptFor(plan.summarize, window));

const { text, finish, usage, error } = await complete(client, {
  system: COMPACTION_SYSTEM,
  messages: [{ role: "user", text: prompt }],
  tools: [],                                   // 摘要不需要工具
  maxOutputTokens: summaryTokens(window),      // 最多占窗口 1/4
  ...(sampling ? { sampling } : {}),
}, signal);

// 三道校验，任何一道不过就放弃这次压缩
if (error) return { error, usage };
if (finish !== "stop") return { error: "the summary was cut off" };   // 被截断 = 废品
if (!text.trim()) return { error: "the summary came back empty" };    // 空的 = 废品
```

**三道校验都在防同一件事：拿坏摘要替换历史。** 坏摘要比不压缩更糟——历史丢了，信息也没保住。失败时**历史原样保留**。

### 9.6 拼回 history：最巧的一处（182-193）

```typescript
const summary = `${SUMMARY_LABEL}\n${text.trim()}`;
const [first, ...rest] = plan.keep;

if (first?.role !== "user") return { history: [], prefix: summary, usage };

return {
  history: [
    { role: "user", text: `${summary}\n\n---\n\n${first.text}` },   // ← 摘要拼进第一条 user
    ...rest.map((m) => withoutReplay(m, { keepReasoning: client.keepsReasoning === "conversation" })),
  ],
  usage,
};
```

**摘要不是单独一条消息，而是拼进第一个保留的 user 消息里：**

```text
压之后：
  user: "Summary of earlier turns...
         ---
         再看 SPY"          ← 摘要 + 原问题合并
  assistant: ...
```

**为什么合并**：对话必须 user/assistant 严格交替。摘要单独插一条会变成 user、user、assistant，结构不合法。

`if (first?.role !== "user")` 这个分支处理另一种情况：如果没保留任何轮次，就把摘要作为 `prefix` 交给下一次提问去拼，同样是为了保证交替。

### 9.7 压缩后，下一轮请求带什么

```text
system prompt
+ history（压缩后的：纪要 + 最近轮次原文）
+ 本轮新问题
```

纪要里保住了什么（`COMPACTION_INSTRUCTIONS` 强制）：

| 信息 | 压缩后 |
|---|---|
| 聊过哪些标的、哪些日期 | ✅ 在 |
| 每个数字 + 来源工具 + 日期 | ✅ 在 |
| 用户的要求和约束 | ✅ 在 |
| 结论和评级 + 依据 | ✅ 在 |
| 没解决的问题 | ✅ 在 |
| 500 字的分析过程 | ❌ 丢了 |
| 工具返回的原始数组 | ❌ 丢了，但按 e1 能取回 |

**丢的是过程和原始数据，留的是结论和依据。** 所以"和三天前那次比呢"这种问题仍能回答——模型从纪要看到"三天前做过什么"，必要时 `evidence(e1)` 取回当时的数字。

### 9.8 设计要点

1. **触发线 1/2，不是 9/10**——提前压，因为 context rot 在窗口满之前就开始了
2. **保留线 1/4**——最后一轮是当前工作上下文，尽量不动
3. **按轮切不按条切**——避免"半轮"造成重复劳动或失忆，并保证 user/assistant 交替
4. **三步降级**：卸载 → 砍长文本中间 → 整段砍中间，每步都保留首尾
5. **JSON lines 渲染防注入**——每条内容被转义，无法伪装成别的 role
6. **摘要拼进第一条 user 消息**——保证 user/assistant 交替
7. **失败就放弃**——三道校验不过，历史原样保留，宁可这次不压

## 十、子 agent 委派（delegation.ts，566 行）

读这块最容易产生的三个疑惑，本节就按这三个问题组织：

1. 哪里限制了子 agent 只能用部分工具？为什么？
2. "传证据"是什么？给子 agent 必要数据？
3. 预算到底怎么分？是 token 吗？

*（子 agent 预算的三层嵌套与时间错位：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 10-1　预算不是分配，而是「一个共享计数器 + 每个 agent 各自的上限」。*

### 10.1 委派是怎么发生的

主 agent 的工具列表里多一个 `run_agent`（`delegation.ts:150`）：

```typescript
{
  name: AGENT_TOOL,              // "run_agent"
  kind: "agent",                 // ← 关键：执行类，不是查询类
  parallelSafe: true,
  input: z.object({
    agent: z.enum(names),                       // 选哪个子 agent（枚举，不能编）
    title: z.string().min(3).max(...),          // 界面显示的一行标题
    brief: z.string().min(10).max(...),         // 任务说明
    evidence: z.array(...).optional(),          // 要传过去的证据 id
  }),
}
```

`brief` 的 description 点明了核心约束：

> *The agent starts fresh, so the brief is all it knows of the question.*

**`starts fresh`** ——子 agent 看不到主 agent 的对话历史，`brief` 就是它知道的全部。



### 10.2 疑惑一：哪里限制它只能用部分工具？目的是什么？

#### 先分清：模型传的是"名字"，不是"工具"

看 `run_agent` 的入参（`delegation.ts:157`）：

```typescript
input: z.object({
  agent: z.enum(names),                        // ① 选哪个 agent —— 只是一个名字
  brief: z.string().min(10).max(...),          // ② 任务说明
  evidence: z.array(z.string()).optional(),    // ③ 附带哪些数据
})
```

**模型能指定的只有"用哪个 agent"，它指定不了工具。**

这个区别是理解限制的关键：

```text
❌ 模型说："我要用 technical 这个 agent，并且只用 get_us_closes 这一个工具"
✅ 模型说："我要用 technical 这个 agent"            ← 只能这样
   然后代码去查 technical 的配置 → 配置里写了它能用哪几个工具
```

#### 工具来自配置，不来自模型

```text
agents/technical 的配置
{
  "name": "technical",
  "tools": ["get_us_closes", "technical_indicators", "price_history"]   ← 就这三个
}
```

#### 限制发生在哪一行（`delegation.ts:219-222`）

```typescript
run: async ({ agent, brief, evidence }) => {
    // ① 按名字找到配置文件
    const agentFile = agents.find((item) => item.name === agent);

    // ② 用配置里的 tools 列表，从全部工具中过滤
    const registry = new ToolRegistry([
      ...this.dataTools.filter((tool) => agentFile.tools.includes(tool.name)),
      //                 ↑ 系统全部工具（可能 20 个）   ↑ 配置里声明的（3 个）
      ...this.options.core,
    ]);

    // ③ 用这个 registry 启动子 agent
    runAgent(child, brief, { registry, ... });
}
```

**第 ② 步从 20 个里筛出 3 个，这就是"限制"。**

#### 具体走一遍

系统里 `this.dataTools` 有 20 个：

```text
get_us_closes, technical_indicators, price_history,
get_fundamentals, get_balance_sheet, get_income_statement,
get_news, get_global_news, get_insider_trades,
get_macro_series, get_event_probabilities, ...（共 20 个）
```

两个 agent 的配置不同：

| agent | `agentFile.tools` | 过滤后 registry |
|---|---|---|
| `technical` | `[get_us_closes, technical_indicators, price_history]` | **只有这 3 个** |
| `fundamental` | `[get_fundamentals, get_balance_sheet, get_income_statement]` | **只有这 3 个** |

模型调 `run_agent(agent="technical")` → 子 agent 的 registry 里只有 3 个工具。

**子 agent 之后循环时要调第 4 个工具，会直接报"未知工具"**——因为 `registry.get(name)` 查不到。

#### 模型能不能绕过

**不能。** 两层 registry 是独立的：

```text
主 agent 的 registry  = [配置给主 agent 的工具] + [run_agent, use_skill, evidence, ask_user]
子 agent 的 registry  = [该 agent 配置的工具]   + [core 工具]
```

主 agent 看不到子 agent 的工具，子 agent 也看不到主 agent 的。**`run_agent` 是唯一的跨界通道，而它只接受名字。**

#### 目的：不是安全，是精准度

按重要性排三个理由：

```text
① 工具 schema 会进 prompt，20 个工具的 schema 几千 token
   只给 3 个 → 省 token；而且工具越少，模型选错的概率越低

② 不同 agent 专长不同
   技术面分析师只该有技术指标，不该有内部人交易
   给多了它会乱用，报告就跑偏

③ 安全边界（次要）
   某些 agent 不该能查某些数据源
```

**所以这是"按配置裁剪能力"，不是"安全沙箱"。** 真正的权限控制（角色、租户隔离）是另一层，见主文档第 8 节。

### 10.3 疑惑二：传递证据是什么

**场景**：主 agent 已经查了 `e1`（QQQ 价格）、`e2`（SPY 价格），现在要委派子 agent 做对比分析。

```text
不传 evidence：
  子 agent 从零开始，不知道数据在哪
  → 自己重查一遍（重复劳动，双倍 token）

传 evidence: ["e1", "e2"]：
  brief 后面直接附上这两份完整数据
  → 直接分析
```

代码（`given()`，264-283）：

```typescript
private given(ids: readonly string[], context: ToolContext): string[] {
  const scope = context.evidence;
  return [...new Set(ids)].map((id) => {
    const resolved = resolveReferences({ ref: id }, scope, scope);
    const record = scope.get(id);
    if (!resolved.ok || !record) throw new ToolRefusalError(...);   // ← 启动前就拒绝
    return renderResult({ id, tool: record.tool, payload: resolved.value, ... });  // 展开成文本
  });
}
```

拼进 brief：

```typescript
runAgent(child, briefWith(brief, given), { ... })
```

**为什么必须在启动前校验**（注释）：

> *refused, before the run starts, when one cannot be read from this call (unknown, from the same step, or kept elsewhere)*

三种取不到，直接拒绝启动——**不让子 agent 白跑一趟**：id 不存在 / 来自同一 step / 数据在别的机器上（`local_only`）。

**注意：这是"传数据"，不是"共享记忆"。** 子 agent 拿到 `e1` 的内容后，对主 agent 的对话一无所知。


### 10.4 疑惑三：预算到底怎么分配

**先明确：是 token（输入 + 输出都算），都要花钱。**

#### 先纠正一个误解：预算没有"分配"

很多人以为是这样：

```text
❌ 问题总额 50 万 → 切给 A 10 万、B 8 万、C 6 万
```

**实际不是。没有"切蛋糕"这个动作。** 真实机制是：

```text
✅ 一个全局计数器 + 每个 agent 各自的上限 + 每次调用前查两个数
```

| 概念 | 是什么 |
|---|---|
| **全局限额** `question.tokens` | 一个**总数上限**，不是一个待分配的池子 |
| **各自上限** `agent.tokens` / `steps` | 每个 agent 自己最多用多少，互相独立 |
| **实时累加** `spentTokens()` | 每次问它"到现在一共用了多少" |

#### 检查发生在哪（`loop.ts:195`）

每次调用模型前都会查：

```typescript
capReached(
    spec.caps,                                 // 我自己的配置
    step,                                      // 我跑到第几步
    usage.inputTokens + usage.outputTokens,    // ① 我自己用了多少
    deps.spentTokens?.() ?? 0,                 // ② 大家加起来用了多少 ← 实时问
    now() - started,
)
```

`spentTokens` 是回调函数，**主 agent 和所有子 agent 拿到的是同一个**：

```typescript
spentTokens: this.options.spentTokens,     // 传给 runAgent 的
```

所以 `technical` 用的、`fundamental` 用的，**都进同一个计数器**。

#### 走一遍真实过程（总额 50 万）

```text
时刻 1  主 agent 自己跑，用 8 万            → 累计 8 万   没超
时刻 2  派 technical，它用 10 万            → 累计 18 万  没超
时刻 3  派 fundamental，它用 12 万          → 累计 30 万  没超
时刻 4  又派 news，它用 10 万               → 累计 40 万  没超
时刻 5  又派 macro，它用 10 万              → 累计 50 万  卡线
时刻 6  还想再派 → 一查 50 万 → 全部停
```

**没有任何"预先分好"的步骤，就是边用边累加，撞到上限就停。**

#### `capsFor` 返回的两个 token 字段，含义完全不同

```typescript
return {
  steps: own.steps ?? agentFile.steps,
  tokens: own.tokens,                                 // 我自己最多用多少
  turnTokens: this.options.limits.question.tokens,    // 大家一起最多用多少
  timeMs,
};
```

| 字段 | 含义 | 超了会怎样 |
|---|---|---|
| `tokens` | 我自己最多用多少 | **我自己停**，别人继续 |
| `turnTokens` | 大家加起来最多用多少 | **所有 agent 都停**（因为都查同一个数） |

**这就是 `Caps` 里为什么要分两个 token 字段**——一个是"个人额度"，一个是"团队总额度"。

#### 为什么 token 不做"切分"

假设真按切分来：

```text
问题 50 万，预计 3 个子 agent → 每个预分 16 万
```

问题在于**你事前不知道会派几个、各自多难**：

- 只派 1 个 → 它用 16 万就停，剩下 34 万浪费
- 派了 5 个 → 分不出来，或者每个只能分 10 万，都不够用

**共享总额 + 各自上限**更灵活：需要多的就多花，只要总数不超。

#### 时间预算才是"动态算"的，也不是预先切

```typescript
const left = Math.max(0, ends - reserve - reserve / 4 - Date.now());
const timeMs = Math.min(own.timeMs, left);      // 取更小的那个
```

**按"启动时还剩多少"算**：

```text
问题截止 660 秒，reserve 120 秒 → 子 agent 最晚 660 - 120 - 30 = 510 秒

technical 在 50 秒时启动  → 有 460 秒
fundamental 在 200 秒时启动 → 只有 310 秒   ← 越晚启动的越少
```

#### 为什么时间要减 `reserve/4`（唯一真正"切"的地方）

```text
时间轴（600 秒总预算，reserve = 120 秒）

0 ─────────────────────── 480 ──────── 600
    主 agent 采集            ↑            ↑
                            停止采集      硬截止
                            ↓
                      子 agent 必须在这之前完成
                      即 480 - 30 = 450 秒
                      （reserve/4 = 30）
```

**理由**：子 agent 写完报告后，主 agent 还需要时间**读报告、写进最终答案**。如果子 agent 拖到 480 秒才回，主 agent 只剩 120 秒，光写答案都不够。

#### 委派数量上限（189-193）

```typescript
const most = this.options.limits.subagentsPerQuestion;
if (most !== undefined && this.started >= most) {
  throw new ToolRefusalError(`This turn has used its ${most} agent runs; answer with what you have.`);
}
```

**注意注释**：

> *The slot is taken before anything is awaited, so parallel calls cannot overrun a set limit.*

**在 `await` 之前占坑**——否则 5 个并发请求同时检查 `started >= most`，全过，实际跑了 5 个。

拒绝措辞也有讲究：**`answer with what you have`**（用手头的回答）——告诉它接下来该干什么，不只是"你不能调了"。

#### 三层防护是配套的

```text
① 数量上限  subagentsPerQuestion        防"委派爆炸"
② 时间错位  子 agent 早 reserve/4         防"报告回不来"
③ token 池  所有 agent 共享 turnTokens    防"总量失控"
```

只限数量 → 子 agent 越跑越久；只限时间 → 主 agent 一次派 20 个；只限 token → 时间先到报告还没写完。

#### 一句话

```text
token：不切分。一个全局计数器，每个 agent 都去查
       超自己的 tokens → 自己停；超全局 turnTokens → 全停
时间：不预先切。按启动时剩余算 deadline
真正"切"的只有一处：主 agent 的 reserve 留给最终答案，子 agent 必须提前 reserve/4 完成
```

**记住：预算是"限额 + 累加"，不是"分配"。**

### 10.5 `settle` 与 `close`：保证恰好结束一次

#### 先看会出什么问题

子 agent 结束有两条路，**它们可能同时发生**：

```text
路径 A：子 agent 自己跑完    → settle() 正常收尾，发 agent.completed
路径 B：主 agent 时间到了     → close() 强制收尾，发 agent.cancelled
```

如果两条路都走通，就会出事：

```text
• 运行记录里同一个 run 出现两条：一条 completed，一条 cancelled
• 前端在"已完成"之后又收到一条"已取消"
• 统计时这个任务被算两次，成本、成功率都失真
```

举一个真实场景：主 agent 给子 agent 留 60 秒，子 agent 在第 59.8 秒写完报告，主 agent 在第 60 秒触发 `close()`。

```text
t=59.8s  子 agent 的 runAgent 返回    ← 路径 A 准备收尾
t=60.0s  主 agent 的定时器到点        ← 路径 B 准备收尾
```

**两条路各有各的理由，谁也不算错，但只能有一条生效。**

所以需要"恰好结束一次"的保证。

#### 关键机制：`unfinished` 这个 Map 当仲裁者

```typescript
private readonly unfinished = new Map<string, string>();   // run id → agent 名
```

子 agent 启动时登记：

```typescript
this.unfinished.set(run, agentFile.name);
```

收尾时**用 `delete` 的返回值判断自己是不是第一个**：

```typescript
// A run close() already finished, having waited for it long enough, has no more to report.
if (!this.unfinished.delete(run))
  return { status: "cancelled", report: "", summary: "", reason: "cancelled" };
```

这是 Map 的原子性保证：**同一个 key 的 `delete` 只会成功一次**，第二次返回 `false`。

```text
谁先 delete 成功，谁负责收尾、谁发事件
后到的那个发现 false，直接退出，不发任何事件
```

#### 三种情况怎么走

**① 子 agent 先跑完**

```text
settle() → unfinished.delete(run) 返回 true
        → 正常收尾，发 agent.completed
之后 close() 被调用 → unfinished 里已无此 run → 不发事件
```

**② 时间先到**

```text
close() 先遍历 unfinished → 标 cancelled，发 agent.cancelled
子 agent 后来跑完 → settle() → delete 返回 false → 直接 return，不发事件
```

**③ 几乎同时**

JS 是单线程，这两个 `delete` 不会真正并行，谁先进事件循环谁赢。**另一个必然拿到 `false`。**

#### 三道防护各自防什么

| 防护 | 代码 | 防什么 |
| --- | --- | --- |
| `try/catch` 转 outcome | `outcome = await work()` 包在 try 里 | 子 agent 内部崩溃炸穿主循环 |
| `delete` 返回 false 就退出 | `if (!this.unfinished.delete(run)) return` | **重复收尾**（本节核心） |
| 空报告判失败 | `if (!report && status === "completed")` | 状态说完成，但报告是空的 |

第二条是"恰好一次"的核心；第一、三条是配套的完整性保证：一个防崩溃、一个防假成功。

#### `close()` 还做了第二件事：静音迟到事件

```typescript
async close(ms: number = CALLS.subagentsStopMs): Promise<RunRecord[]> {
  await Promise.race([
    Promise.allSettled([...this.pending]),                       // 等所有子 agent
    new Promise((resolve) => setTimeout(resolve, ms).unref?.()), // 最多等 ms
  ]);
  this.closed = true;
  for (const [run, agent] of this.unfinished) {
    this.runs.push({ run, agent, status: "cancelled", messages: [] });
    this.options.emit(run, this.options.main, {
      type: "agent.failed",
      error: { kind: "cancelled", message: message("run.cancelled") },
    });
  }
  this.unfinished.clear();
  return [...this.runs];
}
```

`this.closed = true` 之后，子 agent 的 emit 被拦住：

```typescript
emit: (e) => { if (!this.closed) emit(...) }
```

**迟到的结果不再污染主流程。**

想象：主 agent 已经写完答案、准备返回，某个子 agent 才刚跑完，还想发 `agent.completed`。如果放行，前端会在"已完成"之后又收到一条事件。

`closed` 标志把这类迟到事件全部静音。

#### 完整时序

```text
主 agent 时间快到了
    ↓
close(ms) 被调用
    ↓
Promise.race：等所有子 agent，最多 ms
    ↓
    ├─ 有些在 ms 内跑完 → 它们自己 settle()，delete 成功，正常收尾
    └─ 有些超时没跑完 → close() 遍历 unfinished，标 cancelled
    ↓
closed = true → 之后所有迟到事件被静音
    ↓
返回 runs 记录
```

那个超时的子 agent 之后真的跑完了会怎样？

```text
settle() → unfinished.delete(run)
        → close 已经 clear 过 → 返回 false
        → 直接 return，不发事件，不写记录
```

**它干完了活，但结果不会被计入**——因为在主 agent 眼里它已经被取消了。

#### 一句话

```text
settle()       = 子 agent 自己收尾，靠 delete 保证只成功一次
close()        = 主 agent 强制收尾，超时的标 cancelled，之后静音
unfinished Map = 唯一仲裁者，谁先 delete 成功谁负责
closed 标志    = 静音闸，防止迟到事件污染已结束的流程
```




### 10.6 它在多 agent 谱系里的位置

「多 agent」不是一个东西。先看它属于哪一种。

*（四种多 agent 拓扑：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 10-2　判据是「谁决定下一步做什么」。*

| 形态 | 谁决定下一个发言者 | 代表 |
|---|---|---|
| **① 固定流水线** | **代码**（图/拓扑写死） | py 版 StateGraph |
| **② 角色辩论** | **代码**（轮次计数） | py 版多空辩论 |
| **③ 层级委派** | **模型**（自主调 `run_agent`） | **TS 版** |
| **④ 群体编排** | 模型/路由（自由发言） | AutoGen GroupChat、CrewAI |

**TS 版是 ③**：主 agent 是调度者，子 agent 是被调用的专家，**调用关系由模型自己决定**。

#### 和 py 版（显式定义）的核心差别

```text
【py 版：显式定义】
graph.add_node("market_analyst", ...)
graph.add_edge("market_analyst", "fundamentals_analyst")   ← 谁接谁，写死
graph.add_conditional_edges("bull_researcher", should_continue, {...})

→ 每次都按同一张图跑，路径可预测

【TS 版：层级委派】
主 agent 的工具里有 run_agent(agent="technical")
模型看情况决定：要不要派？派几个？派谁？要不要并行？
→ 每次跑的路径可能不同
```

| 维度 | 显式定义（py 版） | 层级委派（TS 版） |
|---|---|---|
| 谁决定流程 | 代码（图） | **模型** |
| 可预测性 | 高，路径确定 | 低，每次可能不同 |
| 可审计性 | 高，图上能画出来 | 中，要看 trace 才知道走了哪条路 |
| 成本可控性 | 高，步数固定可预估 | 中，靠 caps 兜 |
| 适应性 | 低，题目变了要改图 | 高，模型自己调整 |
| 调试难度 | 低，哪一步出错很清楚 | 高，可能是"选错了 agent" |
| 适合任务 | 流程稳定、步骤明确 | 开放式研究、路径不确定 |

**为什么 TS 版选委派**：它做开放式金融研究，无法预知"这次要不要查技术面、要不要查新闻"。任何固定流程都会有"这次不需要却做了"或"这次需要却没做"。

#### 但它不是「真正的多 agent 协作」

关键区别：**子 agent 之间不通信。**

```text
【TS 版：星型】
主 agent ──派活──→ technical ──报告──→ 主 agent
         ──派活──→ fundamental ──报告──→ 主 agent

technical 和 fundamental 互相看不到，所有交流经过主 agent 中转

【py 版辩论：网状】
bull_researcher ──观点──→ bear_researcher   ← 直接看到对方说的话
bear_researcher ──反驳──→ bull_researcher
              ↓
         研究经理裁决
```

**py 版的"辩论"是 agent 之间真正在交互；TS 版是"委托-汇报"。**

准确说法：

```text
TS 版：多 agent ✔（多个 agent 实例）
       层级委派型 ✔（supervisor 模式，星型拓扑）
       角色协作型 ✘（子 agent 无直接通信）
       workflow 型 ✘（不是固定流水线）
```

面试可以说：

> "TS 版是多 agent，但是**层级委派型**（supervisor），不是角色协作型。主 agent 通过 `run_agent` 调子 agent，子 agent 之间不通信。对比 py 版的固定图 + 多空辩论——那是显式定义、路径可预测、agent 之间有真实交互。选哪种取决于任务：流程稳定用显式图，路径不确定用委派。"

#### 通用视角：多 agent 到底贵在哪

上面说的星型 vs 网状，只是拓扑差异。**把多 agent 抽象出来看，它的代价是普遍存在的，跟具体框架无关。**

先给一条判据。拆成多个 agent 有三种合理理由，**一条都拿不到就是净亏**：

| 理由 | 解决什么 | 代价 |
| --- | --- | --- |
| **上下文隔离** | 子任务的中间过程（几十 KB 原始数据）不污染主线 | 多一次模型循环 |
| **并行** | 独立维度同时跑，延迟取最慢而非求和 | 需并发调度 |
| **工具隔离** | 每个 agent 只看得到该用的工具，减少误选、缩小暴露面 | 需按 agent 筛 registry |

三者互相不能替代，但**强弱不同**：

```text
只有工具隔离成立  → 用 skill 更划算（把流程拼进 prompt，不多开一次循环）
还需上下文隔离或并行 → 才值得拆 agent
```

本仓库三条都成立，所以拆得值；如果只为了"换个工具集"，`specs/skills/` 下那 16 个 skill 就是更轻的做法。

*（两种拓扑，两种代价：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 10-2　星型是加法（可并行、可估算、错误不传染）；交互型是乘法（串行、膨胀、错误互相背书）。*

##### 问题一：上下文是乘法，不是加法

星型拓扑：

```text
主 agent 上下文 = 自己的 + 3 份报告          ← 加法
```

双向交互拓扑（辩论、评审、协商）：

```text
A 第 2 轮要读：B 第 1 轮 + 自己的第 1 轮 + 裁决者的质疑
B 第 2 轮要读：A 第 1 轮 + A 第 2 轮 + 自己的第 1 轮 + 质疑
```

**每轮都让下一轮的输入变长。**N 个 agent、M 轮，单次调用输入接近 `O(N × M)`。

更麻烦的是：**你学过的裁剪机制在这里失效**。

```text
裁掉对方的观点 → 交互就没意义了
不裁 → 上下文迅速打满
```

单 agent 可以用"换指针 + 摘要"解决，多 agent 的共享上下文里，**被裁掉的恰恰是交互内容本身。**

##### 问题二：成本不可预测，而且难设上限

单 agent 的预算能估：

```text
12 步上限 × 每步最大 token = 可计算的封顶
```

多 agent 的乘法效应：

```text
N 个子 agent × 各自步数 + 交互轮数
```

交互型还有第三重不确定：**轮数由"收敛"决定，而收敛本身是个开放问题。**

```text
谁判定收敛？几轮算够？
收敛不了怎么办？跑满 N 轮强行裁决——钱已经花了
```

所以多数生产系统给交互型加的是**固定轮数上限**，本质是"用预算代替收敛判断"。这又让它退化成固定流水线，和 workflow 的区别只剩"内容由模型生成"。

##### 问题三：错误会传染，而且被"加确认"

这是最容易被低估的。单 agent 出错，你可以让另一个视角复核。多 agent 里，**错误会在 agent 之间流转并互相背书**：

```text
A 编了一个数据
    ↓
B 读到后引用它作为反驳依据
    ↓
裁决者看到"双方都认可这个数"
    ↓
幻觉被写进最终结论，且带着"多方确认"的可信度
```

**看起来更严谨，实际上给错误加了确认。**这在辩论、圆桌、评审类拓扑里尤其严重，因为它们的整个设计前提就是"互相采信对方的话"。

真正的防线不是"多几个 agent 互相看"，而是：

```text
关键事实必须有可回溯的出处（evidence id）
没出处的说法，不管几个 agent 同意，都只能标"未证实"
```

##### 问题四：可观测性从树变成有环图

星型的事件流是树，天然可读：

```text
主 run
├─ 子 run A
├─ 子 run B
└─ 子 run C
```

交互型是有环图：

```text
A → B → A → B → …
```

**日志变成来回交织**，出问题后最难回答的一个问题是：**是哪一轮、谁先带偏的？**

可行的缓解手段是把每次交互都当独立 span 记录，并显式标注"第几轮、由谁发起、引用了哪几条证据"。但这已经比单 agent 的 trace 复杂一个量级。

##### 问题五：延迟是叠加的，并行救不了交互

并行能救"维度独立"的任务：

```text
查行情 ┐
查宏观 ├─ 同时跑 → 总耗时 = 最慢那个
查情绪 ┘
```

交互型救不了：

```text
A 说完 → B 才能回 → A 才能再回
```

**必须串行，延迟 = 各轮之和。**你的那个 156 秒任务里，三个子 agent 是并行的；如果改成辩论，同样内容至少翻两三倍时间。

##### 问题六：调试与复现变难

单 agent 失败，输入固定、路径可重放。

多 agent 的失败常常是**顺序敏感的**：

```text
同样三个 agent，换个完成顺序，结论就不同
```

这意味着"跑一遍过了"不等于"稳定过"。要复现得连调度顺序一起复现。

##### 反过来：什么时候多 agent 真的划算

只有两类场景，和上面六个问题一一对应地"值得付这个价"：

| 场景 | 为什么值得 |
| --- | --- |
| **维度天然独立、可并行** | 上下文隔离省 token，并行省时间；错误不互相传染 |
| **需要对抗性检验，且错误代价极高** | 互相攻击能暴露单视角盲点；必须配"末轮人工终审"兜底 |

**共同前提**：关键事实能溯源、轮数有硬上限、失败后果可承受。

##### 一张判断表

| 你的情况 | 该选 |
| --- | --- |
| 步骤固定、可预定义 | **workflow**，别上 agent |
| 一个任务、多维度取材 | **单 agent + 并行工具** |
| 多维度且互相独立、需要深挖 | **星型委派**（supervisor） |
| 需要对抗性检验 | **有轮数上限的交互型** + 证据溯源 |
| 高危决策 | 交互型 + **人工终审**，别让 agent 定 |

**最常犯的错**：把"角色分工"当成多 agent 的理由。

```text
"我们有分析师、风控、交易员三个人"
→ 所以做三个 agent
```

**这是按人组织架构照搬，不是按技术必要性。**如果三个角色的输出互不依赖、不需要对抗，那么一个 agent 顺序做完三件事，成本更低、错误更少、调试更容易。

多 agent 应该由**上下文隔离的必要性**驱动，而不是由"看起来更像一个团队"驱动。

### 10.7 企业级一般选哪种

按"出错代价"和"流程稳定度"两个维度选：

| 场景 | 推荐 | 理由 |
|---|---|---|
| 合规流程、审批链、固定步骤（报销、开户、理赔） | **① 固定流水线** | 可审计、可回放、成本可预估、监管能看懂 |
| 开放式研究、客服分流、路径不确定 | **③ 层级委派** | 灵活；但必须配 trace + caps + 超时兜底 |
| 需要多视角对抗（风险评估、红蓝对抗） | **② 角色辩论** | 辩论能暴露单视角盲区 |
| 实验性、探索性任务 | ④ 群体编排 | 灵活但**极难控成本**，企业极少用 |

**企业的主流选择是 ① 和 ③**，而且常常**混合**：

```text
外层：固定流程（审批链不能乱）
   └─ 某个节点内部：ReAct / 层级委派（这里可以灵活）
```

比如"贷款审批"：流程固定（申请→初审→风控→终审），但**风控节点内部**可能让 agent 自己决定查哪些数据。

**为什么企业少有 ④**：GroupChat 式自由发言，成本不可预测、路径不可复现、出了问题无法回放——这三条在合规场景是致命的。

### 10.8 WorkBuddy 的专家是怎么设计的

**先说结论：专家不是多 agent，是「单 agent + 按需加载参考资料」。**

看实际结构（`~/.workbuddy/plugins/cache/experts/agent-builder-pro/1.0.0/`）：

```text
agent-builder-pro/
├── .codebuddy-plugin/plugin.json     ← 清单：声明 1 个 agent + 12 个 references
├── agents/
│   └── agent-engineer.md             ← 唯一的 agent（人格 + 工作流）
├── references/                       ← 12 份专业知识文档（按需加载）
│   ├── Agent架构与选型.md
│   ├── 多智能体编排.md
│   ├── RAG与知识库检索.md
│   └── ...
└── avatars/
```

`plugin.json` 里关键两行：

```json
"agents": ["./agents/agent-engineer.md"],     ← 只有一个 agent
"references": ["./references/*.md", ...]      ← 12 份知识，不是 agent
```

**所以它的形态是**：

```text
一个 agent（带人格和判断标准）
  ↓ 需要某个领域知识时
用 skill 工具读 references/xxx.md（按需加载进上下文）
```

**这更接近 RAG，而不是多 agent。**

#### 为什么这么设计

| 理由 | 说明 |
|---|---|
| **成本** | 12 个 agent 各带 system prompt + tools，光是固定义务就几万 token。单 agent + 按需读文档，只在需要时花 |
| **一致性** | 一个大脑做判断，不会出现"两个 agent 各说一套" |
| **知识可更新** | 改一份 md 就能更新知识，不用改 agent 逻辑 |
| **责任清晰** | 出错就是这一个 agent 的判断错，没有"谁该负责"的扯皮 |

#### 什么样的专家会用多 agent

只有当**子任务需要"独立上下文 + 独立工具集"**时才有意义：

```text
客服专家（单 agent）        → 一个知识库，按需检索即可
投研专家（可能多 agent）    → 技术面/基本面/新闻各需不同工具集，
                             且要并行跑，才值得拆
```

**判据**：如果两个子任务的**工具集高度重叠**，拆成多 agent 没意义——只增加协调成本。


### 10.9 两种扩展方式的取舍：按需加载 vs 子 agent

WorkBuddy 专家是「单 agent + 按需加载 references」，TradingAgents 是「主 agent + 子 agent 委派」。
**这不是同一件事的两种做法**，而是解决两个不同问题。

| | 按需加载（references） | 子 agent（委派） |
|---|---|---|
| **解决的问题** | 知识太多装不下 | 任务太复杂，要拆解并行 |
| **本质** | **知识扩展**手段 | **任务分解**手段 |
| **上下文** | 共享一个，读进来 | **彼此隔离**，各自独立窗口 |
| **工具集** | 全程一套（不变） | 每个子 agent 一套（不同） |
| **执行方式** | **串行**（一次读一份） | **可并行**（多个同时跑） |
| **token 成本** | 低，只在需要时读一份 | **高**，每个子 agent 都有完整 system + tools |
| **延迟** | 低 | 高（多 agent + 协调开销） |
| **一致性** | **高**（一个大脑决定） | 中（各自判断，可能不一致） |
| **可调试性** | **高**（一条线） | 低（要追多棵树） |
| **知识更新** | **改 md 即可** | 要改 agent 配置（prompt + tools + caps） |

#### 各自的优势与代价

**按需加载：强在成本与一致性**

```text
优势
① 成本低——只加载真正需要的知识，不常驻
② 一致性强——一个大脑判断，不会两个 agent 各说一套
③ 好调试——一条执行线，出错就是这一处
④ 好维护——改知识 = 改 md，不用碰逻辑

代价
① 不能并行——12 个领域只能一个一个来
② 上下文会累积——读 5 份文献，它们都在同一个窗口里
③ 工具集无法差异化——不能"查技术面时只给它技术指标"
```

**子 agent：强在隔离与并行**

```text
优势
① 上下文隔离——子 agent 的几十轮循环不污染主上下文
② 可并行——技术面/基本面/新闻同时跑，墙钟时间大幅缩短
③ 工具集差异化——每个 agent 只拿自己要的，省 token 又防误用
④ 可组合——brief 是自然语言，能动态描述任意子任务

代价
① 贵——每个子 agent 都要完整 system + tools（几千 token 起）
② 慢（串行时）——虽有并行，但协调有开销
③ 信息损耗——父传子只能靠 brief，子传父只有报告，中间过程丢了
④ 难调试——一棵树，要追每个子 agent 的轨迹
```

#### 最本质的差别：上下文隔离的代价

```text
按需加载：
  读了 5 份参考文献 → 5 份都在上下文里 → 后续判断能交叉引用
  但上下文持续膨胀，读到第 5 份时窗口可能已经吃紧

子 agent：
  子 agent 处理 20 轮细节 → 只把结论（报告）带回主 agent
  → 主上下文干净，但看不到中间过程
  → 主 agent 想问"你怎么得出这个结论的？"——问不到
```

**所以子 agent 适合"可以只看结论"的任务，不适合"需要追踪推理过程"的任务。**

#### 怎么选：三条判断链

```text
① 分析维度能提前穷举吗？          （产品形态决定）
   ↓ 不能 → 通用 agent + 按需加载
   ↓ 能
② 各维度的工具集不同吗？          （技术必要性）
   ↓ 相同 → 拆了白拆，用一个 agent
   ↓ 不同
③ 要并行 / 上下文必须隔离吗？     （收益）
   ↓ 是 → 拆子 agent
   ↓ 否 → 一个 agent 顺序跑也行
```

**TradingAgents 三条都满足**（维度固定 + 工具不重叠 + 要并行），所以拆子 agent 值得。
**WorkBuddy 第一条就不满足**（通用助手，不知道用户会问什么），所以只能按需加载。

#### 为什么这不是"偷懒"

假设有人要做「通用投研助手」，照抄 TradingAgents：

```text
只做美股研究 → 可以，维度固定（技术面/基本面/新闻/多空）
要做「美股 + A股 + 港股 + 期货 + 外汇」 → 维度组合爆炸
  50 个标的类型 × 5 个分析维度 = 250 个 agent？
  → 只能退化成一个通用投研 agent + 按需加载分析框架
```

**维度一多，预定义结构就从"优势"变成"负担"。** WorkBuddy 那个设计是把通用性放第一位的必然选择。

关键补充：**即使产品形态允许拆，也要看工具集是否真的不同。**

```text
WorkBuddy 的 12 份 references 用的是同一个读取工具
→ 工具集完全相同
→ 拆 12 个 agent 只会增加 12 份 system prompt 开销，没有任何收益
```

#### 两者可以组合

并不互斥，生产上常见：

```text
单 agent + references（外层：知识管理）
   └─ 遇到需要多工具集并行的子任务
      └─ 派子 agent（内层：任务分解）
         └─ 子 agent 自己也可以按需读 references
```

#### 选错的典型症状

| 症状 | 说明 |
|---|---|
| 该用 references 却拆了多 agent | 成本翻几倍，指标没提升（工具集其实重叠） |
| 该拆子 agent 却硬塞一个 | 上下文爆掉、无法并行、一个失败全盘失败 |

### 10.10 一句话总结

```text
委派 = 递归调用 runAgent，子 agent 用不同 system prompt + 工具子集，从零开始
输入 = brief（唯一信息）+ evidence（按 id 传入的完整数据）
预算 = 限额 + 累加（不是分配）：全局计数器共享，各自上限独立，时间按剩余算
防护 = 数量上限（await 前占坑）+ settle 幂等收尾 + close 超时兜底

谱系 = 层级委派型（supervisor），不是角色协作型
      子 agent 之间不通信，所有交流经主 agent 中转（星型）
企业 = 主流是①固定流水线（合规可审计）+③层级委派（灵活），常混合
      WorkBuddy 专家 = 单 agent + 按需加载 references，不是多 agent
```

---

## 十一、企业级是不是也这么做

*（企业级上下文治理：比单机多四件事：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 11-1　机制一样，企业多的是治理：分层记忆、配额头寸、可审计、成本归属。*

**两层机制本身在企业里不变**（轮间压缩 + 轮内裁剪），变的是外面这四层：

| 多做的 | 为什么 |
|---|---|
| **① 分层记忆** | 工作记忆（任务态，代码维护）/ 情节记忆（历史会话，可检索）/ 语义记忆（用户偏好，跨会话）。各自不同 TTL，不全塞进上下文 |
| **② 按租户配额** | 压缩和裁剪都计 token 成本，按 `tenant_id` 归属；某租户爆额度不能拖垮别人 |
| **③ 摘要可审计** | 原文永久留存（压缩只改"下一轮从哪开始"），要能回答"当时用户原话是什么" |
| **④ 成本可见** | 摘要调用本身也花钱，`compaction` 返回的 `usage` 要单独落账 |

**长期记忆另外上系统**：短期靠窗口 + 摘要，跨会话靠 Mem0（抽取事实）/ Zep（时序图谱）/ Letta（分层调页）。

**关键差别不在"怎么压"，而在"压了之后谁负责、算谁的钱、能不能审计"。**

---

## 十二、工具注册与执行（registry.ts，428 行）

前面各节反复用到 `registry.get`、`parallelSafe`、`evidence.publish`，本节回头补上工具层本身。

### 12.1 四个职责

| 职责 | 方法 |
|---|---|
| **注册** | `add()` — 重名报错、schema 必须 object |
| **规格** | `specs(names)` — 生成给模型的工具声明 |
| **并发判定** | `parallelSafe(calls)` — 全都能并发才返回 true |
| **执行** | `execute()` — **永不抛异常**，所有失败转成模型可读文本 |

### 12.2 注册时快速失败（56-64）

```typescript
add(tool: Tool): void {
  if (this.tools.has(tool.name)) throw new Error(`tool ${tool.name} is registered twice`);
  const schema = inputSchema(tool);
  if (schema.type !== "object") throw new Error(`tool ${tool.name} must take an object of arguments`);
  this.tools.set(tool.name, tool);
}
```

**为什么在注册时查而不是调用时查**：

- 重名 → 启动就报错，而不是"有时候调到了错误的那个"
- schema 不是 object → JSON 参数只能是对象，注释原话：*refuse anything else here rather than at the first call*

**配置错误应该在启动时暴露，不要带进运行时。**

### 12.3 并发是怎么判定的

#### 判定链路

```text
每个工具自己声明 parallelSafe: true / false
        ↓
registry.parallelSafe(calls) 检查这一批是不是全都 true
        ↓
loop.ts 按连续的可并发区间分段执行
```

**这是工具层的通用契约，不是某个 agent 的特殊设计。**

#### 工具怎么声明

```typescript
defineTool({
  name: "get_us_closes",
  kind: "data",
  parallelSafe: true,        // ← 只读，可以并发
  ...
})

defineTool({
  name: "place_order",
  kind: "data",
  parallelSafe: false,       // ← 有副作用，必须串行
  ...
})
```

**判定规则：`=== true` 才算可并发。**

```typescript
parallelSafe(calls: readonly ToolCall[]): boolean {
  return calls.every((call) => this.tools.get(call.name)?.parallelSafe === true);
}
```

#### 判据是"有没有副作用"，不是 agent 类型

| 工具特征 | 可并发 |
|---|---|
| 只读查询（查行情、查新闻、算指标） | ✅ |
| 有副作用（下单、发邮件、写库） | ❌ |
| 依赖顺序（后一个用前一个结果） | ❌ |
| 会互相干扰（同时改同一文件） | ❌ |

TradingAgents 几乎全是只读工具，所以大部分是 `parallelSafe: true`。

#### 分段逻辑在 loop.ts（586-598）

`registry.parallelSafe` 只回答"这一批能不能并发"，**怎么切段是 loop 的事**：

```typescript
for (let start = 0; start < calls.length; ) {
    let end = start + 1;
    if (registry.parallelSafe([calls[start]])) {
        while (end < calls.length && registry.parallelSafe([calls[end]])) end++;   // 往后扩
    }
    await Promise.all(workers);   // [start, end) 这一段并发
    start = end;                  // ← 注意是 end，不是 start+1
}
```

走一遍：

```text
调用序列：[查A, 查B, 下单, 查C, 查D]

start=0  查A 可并发 → end 扩到 2（查B也是）→ 遇到下单停
         [查A, 查B] 并发执行
         start = 2

start=2  下单不可并发 → end = 3
         [下单] 单独执行
         start = 3

start=3  查C 可并发 → end 扩到 5
         [查C, 查D] 并发
```

**不可并发的工具会把前后切成两段。**

#### 两个保守细节

**① 未知工具被当成不可并发**

```typescript
this.tools.get(call.name)?.parallelSafe === true
//                    ↑ 找不到时是 undefined
// undefined === true → false
```

**不确定就串行**，这是有意设计。

**② 通用原则：默认串行，显式声明才并发**

因为并发有副作用的工具后果严重，少并行的代价只是慢一点。

| 框架 | 机制 |
|---|---|
| TS 版 | 工具属性 `parallelSafe` |
| LangChain | `Tool` 的 `concurrency` 配置 / `Runnable` 的 batch |
| OpenAI Agents SDK | 默认串行，并行需显式配置 |



### 12.4 执行：六层防线（116-194）

每一步都在**执行前**排除一种情况：

| 顺序 | 检查 | 失败类型 |
|---|---|---|
| ① | 工具在 `allowed` 里吗（模型这次被提供过的） | `unknown_tool` |
| ② | 参数里的引用能解析吗（`closes[-1]`） | `invalid_arguments` |
| ③ | 参数符合 schema 吗（zod safeParse） | `invalid_arguments` |
| ④ | 信号已被取消吗 | `cancelled` |
| ⑤ | 执行（与取消赛跑） | 各类型 |
| ⑥ | 返回值符合 output schema 吗 | `failed` |

**① 的 `allowed` 关键**：

```typescript
const tool = allowed.has(call.name) ? this.tools.get(call.name) : undefined;
if (!tool) {
  return fail(`There is no tool named ${call.name}. Use one of: ${[...allowed].join(", ")}.`, "unknown_tool");
}
```

**两步缺一不可**：`allowed.has()` 管"这次准不准"，`this.tools.get()` 管"实现在哪"。**为什么不能只查 registry**：

| 场景 | 只查 registry 的后果 |
|---|---|
| 模型编造一个 registry 里存在的工具名 | 被允许执行（越权） |
| 子 agent 调主 agent 的工具 | 被允许执行（隔离失效） |
| 报错时想告诉模型"你能用什么" | 不知道，只能说"未知工具" |

报错信息列的是 `allowed` 而不是 registry——既给指引，也不泄露系统里还有哪些别的工具。

#### `allowed` 从哪来：配置驱动，不是运行时生成

```text
agent 配置文件（zod 校验）
  { name: "technical",
    tools: ["get_us_closes", "technical_instructions", "price_*"],   ← 支持通配符
    steps: 8, prompt: "..." }
      ↓ 启动时读取
AgentSpec.tools
      ↓ 每次调用
new Set(spec.tools)  →  传给 execute 的 allowed
```

`tools` 字段支持 `*` 通配（`price_*` 匹配所有价格类工具）——工具多了逐个列容易漏，按前缀分组也是种语义组织。校验正则 `^[a-z*][a-z0-9_*]*$` 只允许小写、数字、下划线、星号，**不合法启动即报错**。

**所以模型的唯一输入是 agent 名字（`z.enum(names)`），能力边界全在配置里。** 同一个 `AgentFile` 还决定了 `steps`（步数预算）、`prompt`（人格）、`tier`——一个文件就是"这个 agent 的完整规格"。

### 12.5 和取消赛跑（159-168）

```typescript
let stop = () => {};
const cancelled = new Promise<"cancelled">((resolve) => {
  stop = () => resolve("cancelled");
  if (context.signal.aborted) stop();
  context.signal.addEventListener("abort", stop, { once: true });
});

const answer = await Promise.race([
  tool.run(parsed.data, { ...context, call: call.callId }),
  cancelled,
]);
```

**为什么 `race`**：工具可能是慢网络请求，`fetch` 未必及时响应 abort。`Promise.race` 保证**用户取消时立刻返回**，不等工具自己停。

`finally` 里必须 `removeEventListener`（194）——长跑 agent 会累积几千个监听器。

### 12.6 错误六分类：这是错误回灌质量的基础

```typescript
type CallFailure =
  | "unknown_tool"        // 工具不存在
  | "invalid_arguments"   // 参数不合 schema
  | "cancelled"           // 用户取消
  | "failed"              // 工具内部错误 / 契约不符
  | "refused"             // 工具主动拒绝（ToolRefusalError）
  | `data_${DataError["kind"]}`;  // 数据层的细分错误
```

```typescript
catch (error) {
  if (context.signal.aborted) return fail(message("call.cancelled"), "cancelled");
  if (error instanceof ToolRefusalError) return fail(error.message, "refused");
  if (error instanceof DataError) return fail(dataFailure(error), `data_${error.kind}`, ...);
  return fail(message("call.failed", {...}), "failed");
}
```

**为什么分类重要**——不同错误，模型该做的反应完全不同：

```text
unknown_tool       → 换个工具
invalid_arguments  → 改参数重试
data_no_data       → 换数据源或告诉用户没有
data_invalid       → 标的代码写错了（还给了候选列表）
refused            → 这个操作不允许，别再试
failed             → 可能是暂时的，可重试一次
cancelled          → 直接停
```

**全归成"失败"，模型只能盲目重试。**

### 12.7 绝不把故障伪装成"没数据"（314+）

```typescript
function dataFailure(error: DataError): string {
  const { source } = error.details;
  if (error.details.code === "every_source_failed")
    return message("call.everySourceFailed", { detail: error.message });
  switch (error.kind) {
    case "no_data":   return message("call.noData", { source, detail: error.message });
    case "invalid": {
      const candidates = error.details.candidates?.map((c) => `${c.symbol} (${c.name})`).join(", ");
      return message("call.invalid", { source, detail: error.message, ... });
    }
  }
}
```

注释：*never an outage passed off as "no data"*。

**三种必须区分**：

```text
no_data              → 查到了，但确实没有（该换来源或告知用户）
every_source_failed  → 所有数据源都挂了（故障，该重试或降级）
invalid              → 标的代码不存在（返回候选列表让模型自己纠正）
```

**最危险的是把"故障"报成"没数据"**——模型会回答"没有这个数据"，实际只是接口挂了。这就是你 demo 里 `NO_RESULT:` 前缀要解决的问题。


### 12.8 输出预算截断（286-291）

```typescript
function bounded(text: string, budget: number) {
  if (text.length <= budget) return { output: text, chars: text.length, truncated: false };
  const note = (shown: number) => `\n[cut: ${text.length - shown} of ${text.length} characters not shown]`;
  const shown = Math.max(0, budget - note(budget).length);   // ← 先扣提示语长度
  return { output: text.slice(0, shown) + note(shown), chars: text.length, truncated: true };
}
```

**先扣掉提示文字本身占的长度再切内容**，否则剪完加上提示就超预算。

提示里告诉模型被切了多少：

```text
[cut: 3200 of 4200 characters not shown]
```

模型看到就知道"还有更多，可以调 evidence 或加参数缩小范围"。

#### `budget` 这个值怎么定

**人工设置，但依据是数据不是感觉。** 默认 `CALLS.resultChars`，调用时可覆盖：

```typescript
await registry.execute(call, allowed, context, 8000)   // 单次覆盖
```

**注意这是字符不是 token**——工具层拿不到 tokenizer（各模型不同），所以用字符近似（约 2 字符 = 1 token）。

**定值方法**：

```text
① 跑一批真实任务，统计每个工具输出的字符分布
   get_us_closes: p50=2.1K, p90=3.8K, p99=42K, max=500K

② 取 p90 作为起点 → 90% 的调用不触发截断

③ 看被截的 10% 是"正常查询"还是"参数太大"
   参数太大（查了 10 年）→ 保持截断，逼模型用 closes[-50:]
   正常查询被截 → 提高 budget
```

**判据是"正常查询是否被误伤"**，不是"能不能装下最多"。典型值 4000~8000 字符（≈2000~4000 token），因为单条结果不该超过剩余空间的 1/10，否则三五条就填满本轮。

**两种定错的症状**：

| 错法 | 后果 |
|---|---|
| 太大（5 万） | 一条吃掉 25K token，三五条填满窗口，被迫频繁压缩（压缩还要调模型，更贵） |
| 太小（500） | 正常查询也被截，模型反复重查换参数，步数暴增 |

**它和 `fitToWindow` 是联动的**：budget 偏大 → messages 增长快 → 更早触发 elide → 模型更常需要 `evidence` 取回 → 多一轮调用。**所以它不只影响"装不装得下"，还影响整条链路的行为。**

### 12.9 返回值也要校验（196-289）

```typescript
const checked = (tool.output ?? NO_DATA).safeParse(answer.payload);
if (!checked.success) {
  return failed(`its data did not fit its contract: ${...}`, "failed", ...);
}
```

**工具返回的数据也要符合声明的 output schema**——防"实现和声明不一致"（声明 `number[]`，实际给 `string`）。

`NO_DATA = z.never()`：没声明 output 的工具**什么都不许返回**。

### 12.10 四种工具类型（`kind`）及其影响

| kind | 含义 | 例子 |
|---|---|---|
| `data` | 取外部数据 | `get_us_closes`、`get_news` |
| `compute` | 在已有数据上计算 | `technical_indicators` |
| `agent` | 委派给子 agent | `run_agent` |
| `control` | 控制流 | `evidence`、`ask_user`、`update_plan` |

**`kind` 决定了它在其他机制里的待遇**：

```text
data     → 可被 elide（老结果可裁）
agent    → 不可裁（报告是结论不是原料）
control  → 不记录 evidence（记账类不产生"证据"）
compute  → 允许参数里带引用（closes[-1] 这种）
```

第 144 行就是：

```typescript
if (tool.kind === "compute" && holdsReference(args)) { ... }
```

**只有 `compute` 类才去解析参数里的引用**——它的输入可能就是别的结果的一部分。`data` 类参数是 ticker/date，不需要。

### 12.11 五个关键设计

1. **注册时快速失败**——重名和非法 schema 在启动时报错，不带进运行期
2. **`allowed` 是"这次允许哪些"，不只是"存不存在"**——每个 agent 可见工具集不同
3. **永不抛异常**——所有失败转成模型可读文本，循环才能继续
4. **错误六分类 + 数据错误三细分**——决定模型该重试、换源、还是停
5. **输出预算先扣提示语再切片**——保证剪完不超预算，并告诉模型切了多少

---

## 十三、模型调用的重试策略（recovery.ts，169 行）

上一节（12.6）讲了**怎么给错误分类**，本节讲**分类之后怎么恢复**。两者配套。

### 13.1 设计精妙在哪：它避开了重试的四个坑

普通重试逻辑（`for i in range(3): try... except: continue`）至少踩一个。它四个都避开了。

#### 坑 1：所有错误都重试 → 白烧钱

```python
for i in range(3):
    try:
        return call_model()
    except:
        continue              # ← 什么都重试
```

**问题**：用户取消、内容审核拒绝、参数不合法，重试一百次也是失败，钱已经花了。

**这里怎么避**：

```typescript
if (error.kind === "aborted") return { action: "fatal" };        // 用户取消，立刻停
if (error.retryable && delayMs !== undefined) return { action: "backoff", delayMs };
return { action: "fatal" };                                       // 不可重试的，直接放弃
```

**只有标记 `retryable` 的才重试。** 典型不可重试：`aborted`（取消）、`content_filter`（审核拒绝）、`invalid`（参数错）。

#### 坑 2：无限重试 → 卡死

```python
while True:
    try: return call_model()
    except: time.sleep(1)      # ← 永远出不来
```

**这里怎么避**：用数组长度当上限。

```typescript
const delayMs = MODEL.retryMs[tried.backoffs];      // retryMs = [1000, 2000]
if (error.retryable && delayMs !== undefined) return { action: "backoff", delayMs };
return { action: "fatal" };                          // 数组耗完 → undefined → fatal
```

```text
backoffs=0 → retryMs[0]=1000        → 重试
backoffs=1 → retryMs[1]=2000        → 重试
backoffs=2 → retryMs[2]=undefined   → fatal
```

**"最多两次"这个规则写在数组长度里，不需要额外计数器。** 想加一次重试只改数组。

#### 坑 3：不同问题用同一招 → 治不好（最关键）

普通重试对所有失败做同一件事，但失败原因根本不同：

| 失败 | 普通重试 | 有效对策 |
|---|---|---|
| 网络抖动 | ✅ 等等再试 | 等一下就好 |
| **上下文超限** | ❌ 再试还是超 | **必须缩小上下文** |
| **输出被截断** | ❌ 再试还会被截 | **必须放宽输出上限** |
| 模型偶尔返回空 | ✅ 再试一次可能好 | 重来一次 |

**四种失败需要四种不同对策。普通重试只对第 1、4 种有效，对第 2、3 种纯属浪费钱**：

```text
上下文超限 → 重试 → 还是超限 → 重试 → 还是超限 → ...（除了花钱什么都没变）
```

**这里怎么避**：决策分成五种动作。

```typescript
type Recovery =
  | { action: "done" }                                    // 结束
  | { action: "backoff"; delayMs: number }                // 等一会（网络问题）
  | { action: "compact" }                                 // 让调用方缩小上下文
  | { action: "regenerate"; maxOutputTokens?: number }    // 重新生成，可能放宽输出
  | { action: "fatal" };                                  // 放弃
```

**这才是"精妙"的核心：失败不是一种，恢复也不是一种。**

#### 坑 4：重试不计费 → 预算算少一半

```python
resp = call_model()      # 花 5000 token，失败
resp = call_model()      # 又花 5000
return resp.usage        # ← 只返回最后一次的 5000
```

**实际花了 10000，账上只有 5000。** 预算统计全错。

**这里怎么避**：

```typescript
setAside = { ...(setAside ?? { inputTokens: 0, outputTokens: 0 }) };
addUsage(setAside, last.usage);      // ← 每次失败都累加
```

`loop.ts` 里两者都要加：

```typescript
addUsage(stepUsage, result.setAside);   // 失败的
addUsage(stepUsage, result.usage);      // 成功的
```

**失败尝试的 token 也是钱。**

### 13.2 决策与执行分离

| 函数 | 职责 |
|---|---|
| `recover()` | **纯决策**——输入一次尝试结果，输出下一步动作 |
| `underPolicy()` | **执行器**——循环调用 `recover` 并按决策执行 |

**为什么分离**：`recover` 无副作用、易单测（给定输入断言输出）；`underPolicy` 只管跑循环。

### 13.3 每种恢复只做一次：三个标志位

```typescript
type Tried = { backoffs: number; regenerated: boolean; compacted: boolean };
```

| 标志 | 作用 |
|---|---|
| `backoffs` | 当 `retryMs` 数组索引，**限制重试次数** |
| `regenerated` | 重新生成**最多一次**（第二次还坏就算结束） |
| `compacted` | 压缩**最多一次**（压完还超限就放弃） |

**靠标志位而不是 if 嵌套**，所以多种恢复可以**连续触发但各自只一次**：

```text
第 1 次：网络错误 → backoff 1s
第 2 次：网络错误 → backoff 2s
第 3 次：成功但空回复 → regenerate
第 4 次：还是空 → done（regenerated 已 true）
```


### 13.4 `cut` 的三条件判定（57 行）

```typescript
const cut = attempt.finish === "length" && attempt.calls === 0
            && (blank || allowed.unseen === true);
```

三个条件同时成立才算"被截断"：

```text
finish === "length"     被 max_tokens 截了
attempt.calls === 0     没有工具调用
blank || unseen         要么空，要么"整段读"模式
```

**为什么要 `calls === 0`**：已经生成工具调用说明是正常结束只是文本没写完，重新生成会导致**工具被重复调用**。

**`unseen` 是什么**：

> *the reply is read whole, not shown as it streams, so a cut one can be asked for again*

```text
流式输出（unseen=false）：用户已经看到部分内容 → 截断了不能重来（会重头再显示一遍）
整段读取（unseen=true）：用户没看到中间过程 → 可以重新生成
```

摘要、lesson 这类用 `complete()`（`unseen: true`）；agent 步骤用流式（`unseen: false`）。


### 13.5 `regenerate` 为什么把输出上限翻倍（60-62）

```typescript
if (cut) {
  const { outputTokens, outputCeiling } = allowed;
  if (outputTokens >= outputCeiling) return { action: "done" };      // 已到顶，放弃
  return { action: "regenerate", maxOutputTokens: Math.min(outputTokens * 2, outputCeiling) };
}
```

注释：*a reply that came back blank is asked for once more, with twice the output when thinking took all of it*。

**推理模型的典型情况**：`maxOutputTokens = 8000`，其中 7900 被 reasoning 吃掉，正文只写了 100 token 就被截。翻倍到 16000 才有空间写正文。

**`outputCeiling` 是刹车**：最多翻一次，防无限翻倍。


### 13.6 走一个组合场景

```text
第 1 次：error.kind = "context"（上下文超限）
  → 不是 aborted；kind === "context" 且 !compacted
  → action = "compact"（让调用方压缩）
  → 压缩后重来；tried.compacted = true

第 2 次：成功，但 finish === "length"（输出被截断）
  → cut = true；outputTokens=8000 < outputCeiling=16000
  → action = "regenerate", maxOutputTokens = 16000

第 3 次：finish === "stop"
  → action = "done"

总花费 = 三次的 token 全算（setAside 累加了前两次）
```

**换成普通重试**：

```text
第 1 次：context 超限 → 重试（同样参数）
第 2 次：还是超限 → 重试
第 3 次：还是超限 → 放弃
结果：花三次钱，一次没成功
```

### 13.7 重试间隔用固定数组而非指数退避

```typescript
retryMs: [1_000, 2_000],              // 步骤级
retryMs: [2_000, 10_000, 60_000],     // 更宽容的场景
```

| 方式 | 优点 | 缺点 |
|---|---|---|
| 指数退避 `2^n × base` | 灵活 | 参数还要调，可能算出奇怪的数 |
| **固定数组** | **一眼看清总共等多久**、可预测 | 不灵活 |

**对 agent 来说可预测更重要**——时间预算是硬约束，重试等待必须能算出来。`[1000, 2000]` 意味着最坏总共等 3 秒，可以直接写进时间预算。

### 13.8 可被取消的等待（112-118）

```typescript
try {
  await sleep(decision.delayMs, signal);
} catch {
  return { last, ...set, cancelled: true };
}
```

`abortableSleep` 把 signal 交给 `node:timers/promises`：

```typescript
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}
```

**用户取消时，正在等 2 秒的重试会立刻中断**——否则用户点了取消还要等 2 秒才有反应。

### 13.9 五个关键设计

1. **决策与执行分离**——`recover` 纯函数无副作用，`underPolicy` 只管跑
2. **每种恢复最多一次**——靠 `tried` 三个标志位，不靠 if 嵌套
3. **重试次数靠数组长度表达**——`retryMs[backoffs]` 取到 `undefined` 就变 `fatal`
4. **失败尝试的 token 也记账**（`setAside`）——否则预算统计少算一半
5. **`unseen` 区分能不能重新生成**——流式输出已给用户看过，截断了不能重来

---

## 十四、会话持久化与恢复（session.ts，826 行）

前面所有机制（压缩、证据、委派、重试）产生的状态，最终都落到这里。

### 14.1 先搞清一问题：轮次是什么

**一轮 = 用户的一次提问，以及由此产生的整轮执行。**

```text
用户问 "分析 QQQ"          ← 这里开一轮
  AI 想了、查了行情、查了新闻、算了指标、写了答案
  → 全部算同一轮
用户问 "那 SPY 呢"          ← 新的一轮
```

**边界靠显式 `turn.id`，不靠推断**——`engine.ask()` 时生成，不是"看有没有 user 消息"猜出来的。

所以"轮"**不是"一次模型调用"**（一轮里可能十几次），也**不是"一次工具调用"**。

### 14.2 文件里两类东西，全是追加

```text
第 1 行  event（step_start）
第 2 行  event（tool_call）
第 3 行  event（tool_result）
...
第 50 行 event（answer）
第 51 行 turn（commit）        ← 这一轮结束
第 52 行 event（新一轮 step_start）
```

**只增不改，一个字都不删。**

| 类型 | 内容 | 用途 |
|---|---|---|
| `event` | 流式事件（每个动作） | 给用户看、审计 |
| `turn` | commit（这一轮 state 变更） | **恢复唯一依据** |
| `evidence` | 证据记录 | 按 id 取回 |
| `model` | 换模型记录 | 清 replay |

**压缩也不是修改**——是**再写一条新的 commit**：

```text
第 60 行 turn（commit，带 replaced：把 history 换成了纪要）
```

第 1~51 行原封不动。恢复时只认最后那条的 `replaced`。

**三条性质**：

```text
① 只追加 → 崩溃时文件永远一致（最多尾部不完整）
② 压缩 = 覆盖式的新记录（不是删除）
③ 删除 = 软删（另写一条"已删除"），物理清除另做
```

### 14.3 写：事件先落盘，commit 最后写

```typescript
ask(question, options): Turn {
    for await (const envelope of turn.events) {
      record(coalesce.add(envelope));        // ① 事件边出边写
      events.push(envelope);
    }
    // ...
    const commit: TurnEntry = {
      kind: "turn",
      turn: turn.id,
      status: result.status,
      ...result.history,                      // replaced / added
      runs: result.runs.map(...),
    };
    this.write([commit]);                     // ② 最后写 commit
}
```

**commit 是"这一轮真的结束了"的唯一标记。**


### 14.4 为什么恢复只认 commit（头注释的答案）

> *Resume rebuilds the conversation from the commits alone, so a turn that never ended (a crash) is shown but not carried on.*

```text
有事件但没 commit → 这一轮崩了
  → 展示给用户看（"上次跑到工具调用就断了"）
  → 但不进历史（不当作已完成）
```

**如果只用事件重建历史会怎样**：

```text
模型看到：
  "我要查 QQQ 行情"     ← 事件里有
  （没有工具结果）        ← 因为崩了
→ 它会困惑：我调了工具但没结果？要不要再调一遍？
```

**所以"半截对话"能展示，但不能拿去做推理的起点。**

### 14.5 commit 存增量，不存全量

```typescript
{
  kind: "turn",
  replaced?: Message[],   // 压缩时：整个 history 被替换成这个
  added: Message[],       // 正常追加的消息
  tokens?: number,        // 模型实测的 token
}
```

恢复时：

```typescript
if (entry.replaced) history = entry.replaced;      // 替换
history = [...history, ...entry.added];            // 再追加
```

**为什么存增量**：

```text
每轮存完整 history → 文件大小 O(n²)
  第 1 轮 10 条、第 2 轮 20 条……第 50 轮 500 条 → 共 12750 条

存增量 → O(n)
  每轮只存新增的 10 条 → 共 500 条
```

**但恢复要依次应用所有 commit**，所以这条路径是"省空间换恢复时间"。

### 14.6 `replaced` 是给压缩用的

append-only 文件不能删，但能用"替换"表达：

```text
文件里：
  原始 30 轮的事件（都在）
  22 轮的 commit（+added）
  1 条带 replaced 的 commit（history = 纪要 + 最近 8 轮）

恢复时：只应用 commit → history 只有纪要 + 8 轮
展示时：事件都在 → 用户往上翻还能看到原文
```

**这就是"会话文件保留全部原文，只改下一轮从什么开始"的实现方式。**

### 14.7 展示与状态用的是两份数据

```typescript
const ids = [...new Set(events.map(e => e.turn).filter(...))];
const shown = new Set(ids.slice(-SESSIONS.replayTurns));       // 只取最近 N 轮
const replay = events.filter(e => e.turn === undefined || shown.has(e.turn));
```

| | 数据源 | 用途 |
|---|---|---|
| `history` | **只用 commit** | 给模型看的上下文 |
| `replay` | 事件，**只取最近 N 轮** | 给用户看的界面 |

**为什么要限制 `replayTurns`**：会话长了界面上要加载几万个事件，卡死。

### 14.8 换模型要清 replay

```typescript
if (entry.kind === "model") {
  if (entry.replayKey === undefined || entry.replayKey !== inForce) {
    history = history.map(m => withoutReplay(m));   // 清掉旧模型的签名数据
    historyTokens = undefined;                       // 实测值也失效
  }
  inForce = entry.replayKey;
}
```

**`replay` 是 provider 的签名数据**（prompt caching / reasoning replay），换模型签名就无效，不清掉直接发会报错。

**`historyTokens` 也要清**——那是上个模型实测的，新模型 tokenizer 不同，值不准了。

和 `budget.ts:88`「改历史后清除后续 replay」是同一原理。

### 14.9 和快照式 checkpoint 的区别

**它确实是 checkpoint，但属于 log-based 不是 snapshot-based。**

| | 快照式（你 demo） | 日志式（这里） |
|---|---|---|
| 存什么 | **完整状态的一个副本** | **状态变化的一条指令** |
| 文件大小 | 每轮存全量 → O(n²) | 每轮存增量 → O(n) |
| 恢复方式 | 直接读出来用 | 从零依次应用 |
| 崩溃半截 | 没存快照 = 丢了 | 事件还在，能展示 |
| 能否审计原文 | 只能看快照点 | **能看全部原文** |
| 恢复速度 | **快** | 慢（要重放） |

**类比**：

```text
快照 = 每写完一章就复印整本书
  第 50 章复印 500 页，总共复印 12750 页
  恢复时翻开最后一份复印件

日志 = 只记"第 N 章增加了哪几页"
  总共记 500 页增量
  恢复时从第 1 章开始一页页加
```

**生产常见组合：日志 + 定期快照**（每 10 轮存一次快照，恢复时从快照开始重放）——这正是数据库 WAL 的做法。

### 14.10 企业级 checkpoint 怎么设计

核心差别不在"怎么存状态"，在**五件事**。

#### ① 存储介质

| | 单机 | 企业 |
|---|---|---|
| 主存储 | 本地文件 | **数据库**（Postgres / MySQL） |
| 大对象 | 同文件 | S3 + 数据库只存指针 |
| 缓存 | 无 | Redis（最近几轮热数据） |

企业要按 `tenant_id` / `user_id` / `time` 查询，文件做不到。

#### ② 并发与锁（最容易出事）

```text
场景：用户在手机上问"分析 QQQ"，同时在网页上问"再看 SPY"
  → 两个请求同时写同一会话
  → 不加锁 → history 互相覆盖 → 对话错乱
```

三种做法：

| 做法 | 说明 |
|---|---|
| **乐观锁** | `WHERE id = ? AND version = ?`，影响行数 0 就冲突重试 |
| 悲观锁 | `SELECT ... FOR UPDATE`，简单但高并发下排队 |
| **分区串行** | 按 `session_id` hash 分片，同一会话落同一机器 → 从根上避免 |

第三种最彻底，很多大厂这么做。

#### ③ 事务一致性：checkpoint 和业务操作要原子

```text
agent 下了单（业务成功）→ 写 checkpoint（失败）
→ 恢复后不知道订单已下 → 重复下单
```

企业做法：**同一事务**，或 **outbox 模式**（业务操作与"待写记录"同事务，后台异步落盘）。

#### ④ TTL 与分级

```text
热（最近 7 天）   → 数据库 + Redis
温（7~90 天）     → 数据库
冷（90 天+）      → 对象存储，只用于审计
超期             → 合规保留期后删除
```

日活 10 万的客服系统，90 天就是几十 GB。

#### ⑤ 审计与合规

企业必须能回答：

```text
· 这个会话是谁的？什么时候开始的？
· 第 3 轮用户说了什么？（原话，不是摘要）
· 系统为什么给这个答案？用了哪些数据？
· 有没有越权访问？
```

**所以必须保留完整轨迹**——这正是 append-only 日志比快照更适合企业的原因。

#### 两种主流架构

**A. 数据库主存 + 事件表**

```text
sessions: id, tenant_id, user_id, state(JSONB), version, updated_at
events:   id, session_id, seq, type, payload, created_at
```

查询走 sessions，审计走 events。**缺点**：两表要保证一致。

**B. 事件溯源（Event Sourcing）**

```text
只有 events 表，状态全从事件重建 + 定期快照加速
```

审计天然完备、无一致性问题。**缺点**：查询要重建，必须有快照。

**TS 版是 B 的简化版**（文件 + commit）。

#### 和企业版的差距对照

| 能力 | TS 版 / 你的 demo | 企业需要 |
|---|---|---|
| 持久化 | 文件 / 快照 | 日志 + 快照 |
| 多租户隔离 | 无 | `tenant_id` + RLS |
| 并发控制 | 无（单用户） | 乐观锁 / 分区 |
| 事务一致 | 无 | 与业务操作同事务 |
| TTL 分级 | 无 | 热/温/冷三层 |
| 审计 | 快照 / 完整轨迹 | 完整轨迹 + 查询能力 |
| 加密 | 无 | 静态加密 + 字段级脱敏 |

**补齐优先级**：

```text
① 多租户隔离（最基础，数据不能串）
② 事务一致性（防重复下单）
③ 并发控制（同一会话多端访问）
④ 审计轨迹（合规）
⑤ TTL 分级（成本）
```

### 14.11 五个关键设计

1. **事件与 commit 分离**——事件给展示，commit 给状态
2. **恢复只认 commit**——半截对话不污染历史
3. **commit 存增量**（`replaced` + `added`）——文件 O(n) 不是 O(n²)
4. **压缩用 replaced 表达**——append-only 不能删，但能"覆盖"
5. **换模型清 replay 和实测 token**——签名失效，实测值也失效

---

## 十五、建议的读法（按问题分遍，不按 1→17 顺读）

这篇文章长，不是因为主循环复杂，而是因为它现在叠了三层内容：

1. **主干**：`loop.ts` 的一个 ReAct 循环怎么跑（第二、四、五章）。
2. **工程专题**：上下文、子 agent、工具、重试、会话各自怎么实现（第七到十四章）。
3. **追问补丁**：每个专题下被反复问清的细节（各章 `####` 小节）。

所以不要从头顺读。按下面三条线读。

*（文章行文地图：已内联在 [code-walkthrough.html](code-walkthrough.html) 中）*

*图 15-1　一条主干、三条下钻线；`####` 追问小节第一遍全部跳过。*

### 15.1 第一遍：只建立主循环骨架

```text
第 2 章  全景：609 行分四块
第 4 章  主循环七步
第 5 章  白板 20 行 vs 这里
第 15 章 本读法
```

**目标**：能说出一次模型 step 的顺序——查预算 → 定收尾 → 裁上下文 → 调模型 → 处理调用 → 写回 messages → 收尾。

这一遍跳过：所有 `####` 小节、第七到十四章、第十六到十七章。

### 15.2 第二遍：只读你卡住的"上下文与消息管理"线

这是目前最容易觉得乱的一块，按这个顺序读：

```text
第 7 章   总览：压历史 vs 裁材料
第 8.1    messages 的格式
第 8.2    估算公式（只看主线和"两次模型步"口径）
第 8.3-8.7  裁什么、裁成什么、裁谁、装到什么时候停
第 8.8    evidence 指针的数据从哪来、怎么取回
第 9 章    跨轮压缩：compaction 怎么把历史写短
第 14 章   落盘与恢复：事件、commit、replay
```

**这一遍要回答的核心问题**：

```text
消息从哪来 → 谁让它变长 → 发请求前怎么测 → 装不下裁什么
→ 裁掉的内容怎么取回 → 跨轮历史怎么变短 → 进程重开怎么恢复
```

8.2 里的这些小节都属于"追问补丁"，第二遍先跳：

```text
输出侧：预留是硬上限
maxOutputTokens 管哪一段
截断发生在哪：provider 端还是 agent 端
先纠正口径：上次 / 下一次
从头走一遍：锚点和增量怎么滚动
估算失准：provider 真说 context 超了怎么办
```

等主干顺了，再回来看它们。它们不是新章节，是对同一个公式的边界说明。

### 15.3 第三遍：按模块补工程能力

想补哪块读哪块，彼此独立：

| 想理解什么 | 读哪章 | 一句话 |
| --- | --- | --- |
| 为什么预算触顶还能写答案 | 第 6 章 ① | Caps 停的是干活，不是说话 |
| 两个时间墙 | 第 6 章 ② | 采集阶段和答案阶段各一条 |
| 工具并发 | 第 6 章 ③ / 第 12.3 | 连续且 `parallelSafe` 才并发 |
| 答案怎么挑 | 第 6 章 ④ | 最后一次真干活之后写的文字 |
| 子 agent | 第 10 章 | 委派、回传、预算、记录 |
| 工具注册与防线 | 第 12 章 | 快速失败、六层防线、错误分类 |
| 模型重试 | 第 13 章 | 不重试 / 退避 / 翻倍输出 / 让上下文变小 |
| 会话恢复 | 第 14 章 | 事件先落盘，commit 最后写 |

### 15.4 第四遍：面试输出与企业扩展

```text
第 11 章  企业级是不是也这么做
第 16 章  关键行号速查
第 17 章  读完之后能说出什么
```

第十章后半段的 WorkBuddy 专家 / 按需加载 / 企业级选型也是扩展，不属于"读懂这段循环"的必读内容。

### 15.5 如果时间很少

只读这三处就能形成完整闭环：

```text
第 4 章    主循环七步
第 7 章    上下文治理总览
第 8.7     裁到装下为止
```

**不用读 `streamStep`（440-560）**：那是流式解析和重试细节。知道它负责一次模型调用、重试和用量统计就够了。

---

## 十六、关键行号速查

| 行号 | 内容 |
|---|---|
| 36 | `Caps` 类型定义（四维预算） |
| 52 | `AgentSpec`（一个 agent 的全部配置） |
| 91 | `AgentOutcome`（status / answer / usage / messages） |
| 126 | `runAgent()` 入口 |
| 153-165 | reserve 计算 + 第一层 deadline |
| 174-183 | `reachCap()`：重设 wall |
| 194 | 主循环 `for (let step = 0; ; step++)` |
| 204 | `const final = cap !== undefined` |
| 210 | `fitToWindow(...)` 裁上下文 |
| 228 | 追加 `WRAP_UP`（只本次请求） |
| 234 | `streamStep(...)` 调模型 |
| 248-293 | 错误分类处理 |
| 308 | `if (calls.length === 0 \|\| final)` 收尾 |
| 334-335 | `runCalls` + 回填 `role:"tool"` |
| 338-341 | 工具"交给人"时以结束语收尾 |
| 354-366 | `answerOf()` |
| 381 | `capReached()` |
| 440 | `streamOnce()`：`toolChoice: "none"` |
| 586-598 | 并发分组（`parallelSafe` 分段） |

### budget.ts 关键行号

| 行号 | 内容 |
|---|---|
| 19 | `requestChars()`：字符数当 token 代理 |
| 32 | `estimateTokens()`：上次实测 + 增量换算 |
| 43 | `CUT` 占位符原文 |
| 51 | `elidable()`：四个可裁条件 |
| 61 | `setAside()`：替换成 id 指针 |
| 76 | `elideOldest()`：从最老开始，跳过最后一条 tool |
| 88-90 | 清除后续 replay（改历史必然失效） |
| 100 | `fitToWindow()`：循环裁到装下 |

### compaction.ts 关键行号

| 行号 | 内容 |
|---|---|
| 31 | `turnsOf()`：按 user 消息切轮 |
| 45 | `compactionPlan()`：超窗口 1/2 才压，留最后一轮若 < 1/4 |
| 62 | `summaryTokens()`：摘要最多占窗口 1/4 |
| 72 | `transcriptFor()`：三步降级把待压内容装进窗口 |
| 91 | `shortenLongest()`：砍最长文本中间，保首尾 |
| 128 | `render()`：一行一条 JSON，防伪装 role |
| 157 | `compact()`：调模型写摘要 + 三道校验 |
| 182-193 | 摘要拼进第一条 user 消息（保证交替） |


### delegation.ts 关键行号

| 行号 | 内容 |
|---|---|
| 150 | `run_agent` 工具定义（input schema 里 `brief` / `evidence`） |
| 186-199 | 委派数量上限（**`await` 前占坑**，防并发绕过） |
| 206-222 | 构造子 `AgentSpec`：**工具集 filter** + 追加两条系统规则 |
| 224-238 | 递归 `runAgent(child, briefWith(brief, given), ...)` |
| 264-283 | `given()`：按 id 取出证据展开成文本，取不到就拒绝启动 |
| 288-347 | `settle()`：三种防护（异常转 outcome / 幂等 / 空报告判失败） |
| 352-375 | `close()`：最多等 ms，未结束的全标 cancelled |
| 363-380 | `capsFor()`：时间 `min(own, ends - reserve - reserve/4)`，`turnTokens` 共享 |


### registry.ts 关键行号

| 行号 | 内容 |
|---|---|
| 56-64 | `add()`：重名 + schema 必须 object，**注册时快速失败** |
| 78-88 | `specs()`：生成给模型的工具声明 |
| 90-93 | `parallelSafe()`：`every(... === true)`，未知工具算不可并发 |
| 116 | `execute()`：六层防线，**永不抛异常** |
| 128-132 | `allowed` 检查：这次允许哪些（不是存不存在） |
| 137-146 | `compute` 类才解析参数引用（`closes[-1]`） |
| 148 | zod `safeParse` 校验参数 |
| 159-168 | 与 `cancelled` promise 赛跑（取消立即返回） |
| 176-192 | 错误六分类（`ToolRefusalError` / `DataError` / 其它） |
| 196-289 | `recorded()`：校验 output schema + 记录 evidence |
| 286-291 | `bounded()`：**先扣提示语长度再切片** |
| 314+ | `dataFailure()`：`no_data` / `every_source_failed` / `invalid` 三细分 |

### recovery.ts 关键行号

| 行号 | 内容 |
|---|---|
| 26 | `Tried` 三个标志位（backoffs / regenerated / compacted） |
| 32-37 | `Recovery` 五种动作 |
| 44 | `recover()`：纯决策函数 |
| 47 | `aborted` → 立刻 fatal |
| 49-50 | `retryable` + 还有 delay → backoff |
| 51-52 | `context` + 未压缩过 → compact |
| 57 | `cut` 三条件判定（length + 无 call + blank/unseen） |
| 60-62 | `regenerate` 输出上限 ×2，受 `outputCeiling` 限 |
| 75 | `underPolicy()`：执行器循环 |
| 104-108 | `setAside` 累加失败尝试的 token |
| 112-118 | 可取消的等待（abort 时立刻返回） |
| 130 | `complete()`：`unseen: true` 整段读取版 |

### session.ts 关键行号

| 行号 | 内容 |
|---|---|
| 3-8 | 头注释：事件给展示，commit 给恢复 |
| 194 | `resume()`：从文件恢复 |
| 340-386 | `ask()`：事件先写，commit 最后写 |
| 368 | `TurnEntry` 结构（`replaced` / `added` / `tokens`） |
| 693 | `restored()`：遍历 entries 重建 |
| 707-712 | 事件：只收集用于展示 |
| 714-724 | 换模型：清 replay + 清实测 token |
| 725-747 | commit：`replaced` 替换 + `added` 追加 |
| 748-760 | `replay` 只取最近 `replayTurns` 轮 + 判断 interrupted |

---

## 十七、读完之后能说出什么

面试可用的十五句话：

1. "它的循环和我手写的一样，只是预算不是单一 `max_steps`，而是 steps / tokens / turnTokens / timeMs 四维，其中 token 还要分『本次 run』和『整个 turn』两层。"
2. "触顶不是 return，是切到一个 `final` 模式：`toolChoice: "none"` 禁工具、追加一次性 `WRAP_UP`、并从时间预算里预留 `reserveMs` 给它。"
3. "工具执行的并发是按 `parallelSafe` 分段的——连续的可并发的才并发，遇到有副作用的工具就切开，避免两个下单并发互相踩。"
4. "上下文治理是两层：轮与轮之间用 `compaction` 把老对话压成纪要（有损，超半窗口才做）；每次模型调用前用 `budget` 把老工具结果换成 id 指针（无损，可取回）。"
5. "裁剪不是删消息，是把某个 result 的 `output` 换成指针——消息结构必须完整，否则协议 400。数据在结果产生时就落盘了，裁剪只是把账本上的明细改成'见附件 e1'。"
6. "摘要要过三道校验（有错误 / 被截断 / 为空就放弃），失败时历史原样保留；拼回时摘要塞进第一条 user 消息，保证 user/assistant 严格交替。"
7. "子 agent 是递归 `runAgent` 调用，从零开始——只能通过 `brief` 和 `evidence` id 传信息；模型只能指定 agent 名字，指定不了工具，工具来自该 agent 的配置。"
8. "预算是限额加累加，不是分配：一个全局计数器所有 agent 共享查询，各自还有独立上限；时间按启动时剩余算，只有 `reserve/4` 那处是真正切出来的。"
9. "它是层级委派型多 agent（supervisor），不是角色协作型——子 agent 之间不通信，所有交流经主 agent 中转。py 版那种固定图 + 多空辩论才是 agent 间真交互。"
10. "企业主流是固定流水线（合规流程）和层级委派（开放式任务）两种，常按节点混合；GroupChat 式自由发言在合规场景几乎不用，成本不可预测且无法回放。"
11. "WorkBuddy 的专家是单 agent + 按需加载 references，不是多 agent——12 个 agent 的固定义务几万 token，而改一份 md 就能更新知识。"
12. "按需加载和子 agent 解决的不是同一个问题：前者是知识扩展（知道得不够多），后者是任务分解（一件事太复杂）。判断链是三条：维度能否提前穷举 → 工具集是否不同 → 是否需要并行/隔离。TradingAgents 三条都满足所以拆得值，通用助手第一条就不满足。"
13. "工具层的核心不是'调函数'，而是把所有失败转成模型能行动的文本：分 unknown_tool / invalid_arguments / cancelled / refused / failed / data_* 六类，因为模型对每类的反应完全不同——改参数、换工具、重试、还是停。数据层还要再细分 no_data / every_source_failed / invalid，把'接口挂了'报成'没数据'会让模型直接给错结论。"
14. "重试不是简单 while+retry，是决策与执行分离：recover 输入一次尝试输出五种动作（done/backoff/compact/regenerate/fatal）。精妙在于四种失败四种对策——上下文超限要压缩、输出截断要放宽上限、网络错要等待、空回复要重生成，普通重试对前两种纯属烧钱。另外每种恢复只做一次（靠三个标志位），失败尝试的 token 也要记账，流式输出截断了不能重新生成。"
15. "会话持久化是 append-only 日志，两类记录：事件（每个动作，给展示和审计）和 commit（一轮结束时的状态变更，是恢复的唯一依据）。恢复只认 commit，所以崩溃留下的半截对话能展示但不进历史。commit 存增量（replaced + added），文件 O(n) 而不是每轮存全量。这和快照式 checkpoint 是同类但不同实现——log-based 省空间、能审计原文，snapshot-based 恢复快但只有离散点。企业版还要加多租户隔离、并发锁、与业务操作同事务、TTL 分级。"
---

## 十八、自测题：检验你真正读懂了没有

题目分三档，按"能不能答出来"判断掌握程度：

```text
★   记得事实       答不出说明章节没读进去
★★  说得清因果     答不出说明只背了结论、没懂为什么
★★★ 能推演新情况   答不出说明还不能迁移，面试深问会卡
```

建议先盖住答案自己答，再展开对照。答偏了回对应章节重读。

### 18.1 主循环骨架（第二、四、六章）

**题 1 ★** 主循环七步的顺序是什么？哪一步只在触顶后才换形态？

<details>
<summary>参考答案</summary>

```text
① 检查预算      capReached(caps, step, tokens, turnTokens, elapsed)
② 判定收尾模式  const final = cap !== undefined
③ 裁上下文      fitToWindow(bound, system, messages, tools, output, measured)
④ 组装请求      final 时追加 WRAP_UP
⑤ 调模型        streamStep(spec, messages, final, maxOutputTokens, …)
⑥ 处理调用      runCalls(result.calls, new Set(spec.tools), …)
⑦ 收尾判断      无调用或 final → answerOf(messages.slice(history.length), …)
```

**② 是唯一的形态切换点**：一旦 `cap` 有值，之后每一步都是 `final` 模式。

三个容易记错的地方：

```text
③ 在 ④ 之前    要先裁到装得下，再组装请求
② 在 ③ 之前    final 会影响输出上限的计算（finalOutputTokens 更小）
⑦ 有两个条件   不只看 final，还要看 calls.length === 0
```

**为什么 ② 和 ⑦ 看起来重复其实不是**（见题后补充）：② 是"这一轮按什么规则跑"的开关，影响 ③④⑤ 的内容；⑦ 是"这一轮跑完退不退"的判定，依赖 ⑤ 的返回结果。中间隔着一次网络往返，无法合并。

</details>

**题 2 ★★** 面试官问："你们 agent 的预算怎么设计的？"——只设一个总 token 上限行不行？

<details>
<summary>参考答案</summary>

这题考的是**预算的层级感**。直接答"设个总上限就行"，会漏掉一个真实漏洞。

##### 只设一个总 token 上限，会漏掉什么

因为**一次 turn 里可能跑多个 run**（主 agent + 若干子 agent），成本是按 run 分别产生的。

```typescript
export type Caps = {
  steps: number;
  tokens?: number;        // 本次 run 自己的 token 上限
  turnTokens?: number;    // 整个 turn 的累计上限，跨 run
  timeMs?: number;
  reserveMs?: number;
};
```

两者怎么生效：

```text
tokens      每个 run 自己数自己的，靠 runAgent 内的 usage 累加
turnTokens  跨 run 累加，靠 deps.spentTokens() 回调
```

关键在 `spentTokens` 是**从父级传下来的同一个函数**（`delegation.ts:237`）：

```typescript
spentTokens: this.options.spentTokens,   // ← 子 agent 直接用父级的计数器
```

所以子 agent 花的 token 会累加到主 agent 的计数上。

**只有 `tokens` 会出什么事**：

```text
主 agent  用 8 万，没超自己的 10 万
macro     用 3 万，没超 10 万
quant     用 3 万，没超 10 万
risk      用 3 万，没超 10 万
────────────────────────────
合计      17 万 ← 爆了，但每个都"合规"，没人发现
```

`turnTokens` 就是补这个漏洞的**全局闸门**；`tokens` 是**局部闸门**。

两层都要：局部防单个 agent 失控，全局防整体超支。

</details>

**题 3 ★★** 触顶之后为什么不直接 `return`，而要切换到 `final` 模式？

<details>
<summary>参考答案</summary>

因为**触顶停的是"干活"，不是"说话"**。

直接 return 会让用户拿到空白，或者一句"预算用完了"。切到 `final` 模式做三件事：

```typescript
// ② 判定 final
const final = cap !== undefined;

// ④ 组装请求：追加一次性提示
request = final ? [...messages, { role: "user", text: WRAP_UP }] : messages;

// ⑤ 调模型：禁止再调工具
...(final ? { toolChoice: "none" as const } : {})
```

外加时间上预留 `reserveMs` 专供写答案。

**三处的分工**：

| 处置 | 作用 |
| --- | --- |
| `toolChoice: "none"` | 从协议上禁止再调工具，模型想调也调不了 |
| `WRAP_UP` | 提示模型"现在该写结论了，不要再找数据" |
| `reserveMs` | 保证有足够时间把话说完整 |

`WRAP_UP` 只追加在**这一次请求**里（`request` 变量），不写回 `messages`——因为它是临时指令，不该成为历史的一部分。

**代价**：答案质量可能不如正常流程（数据没收全就要下结论），但至少是个答案，而且明确告知用户"这是预算内能给出的最好结果"。

</details>

**题 4 ★★★** 假设 `timeMs = 600_000`，`reserveMs` 未配置，`finalGraceMs = 120_000`。第一层定时器在什么时候 abort？为什么不是 600 秒？

<details>
<summary>参考答案</summary>

`reserve = min(finalGraceMs, timeMs / 4) = min(120_000, 150_000) = 120_000`。

```typescript
setTimeout(() => deadline.abort(), Math.max(0, timeMs - reserve - (now() - started)))
```

所以是 `600_000 - 120_000 = 480_000`，即**第 480 秒 abort 采集阶段**。

留出的 120 秒专门给最终答案。如果等到 600 秒才 abort，模型没时间写结论。

**注意 `min` 里的 `timeMs / 4`**：预算很小时 reserve 也跟着变小，否则会出现"reserve 比总预算还大"。

</details>

**题 5 ★★★** 工具并发分组时，如果调用顺序是 `[read_a, write_b, read_c, read_d]`，会分成几段？为什么不能全部并发？

<details>
<summary>参考答案</summary>

分成三段：

```text
[read_a]  [write_b]  [read_c, read_d]
```

规则是**连续且 `parallelSafe` 才并发**，遇到有副作用的工具就切开。

分段逻辑（`loop.ts:586-598`）大致是：

```text
从头扫，连续的安全工具攒成一批
遇到不安全的 → 前面的批先执行完
               → 单独执行这个
               → 后面重新开始攒批
```

**为什么不能全并发**：`write_b` 可能改变 `read_c` 的结果。

```text
如果四个一起跑：
  read_c 看到的是 b 执行前还是执行后的状态？  ← 取决于调度顺序
  → 结果不可复现，同样输入两次跑出两个答案
```

**判据是"有没有副作用"，不是"读/写"的字面意思。**这两个容易混淆的例子：

| 工具 | 看起来 | 实际 |
| --- | --- | --- |
| `get_price` | 读 | 无副作用 → 可并发 |
| `get_news` | 读 | 无副作用 → 可并发 |
| `evidence` 取回 | 读 | 无副作用 → 可并发 |
| `ask_user` | 读 | **有副作用**（会阻塞等人） → 不可并发 |
| `run_agent` | 派活 | **有副作用**（子 agent 可能写状态） → 不可并发 |

**保守的地方**：宁可少并发也不误并发。两个 `read` 都并发失败，代价是慢；两个有副作用的并发踩了，代价是**数据不一致**。

</details>

### 18.2 上下文治理（第七、八章）

**题 6 ★** 轮内裁剪和跨轮压缩，哪个有损、哪个无损？

<details>
<summary>参考答案</summary>

```text
budget（轮内裁剪）     无损 —— 换指针，能按 id 取回
compaction（跨轮压缩） 有损 —— 换纪要，细节可能丢
```

**「无损」要加限定，这是最容易记错的地方。**

```text
对主 agent：无损   —— 指针留在上下文里，知道 e1，能调 evidence 取回
对摘要模型：有损   —— 它只有一次 complete() 调用，没有 evidence 工具，打不开指针
```

所以压缩这个动作本身是有损的：**摘要模型看得到 `[e1]`，但看不到背后的数据**，纪要里只能写"做过行情查询"，写不出"20 日线 659.17"。

完整的对比：

| | budget（轮内） | compaction（跨轮） |
| --- | --- | --- |
| 触发 | 每次发送前，请求超窗 | 历史超窗口一半 |
| 手段 | 把 `output` 换成指针 | 老轮次写成纪要 |
| 上下文里剩什么 | `[e1] get_us_closes` | 一段自然语言 |
| 主 agent 能取回吗 | ✅ 知道 id | ⚠️ id 可能不在纪要里 |
| 原历史 | 完好 | 完好（只在会话日志里） |

**一句话：数据永不丢，线索会变弱——裁剪留指针（线索强），压缩换纪要（线索弱）。**

</details>

**题 7 ★★** `messages` 数组会不会超过 context window？会不会因此报错？

<details>
<summary>参考答案</summary>

**可以超，不会报错。**

context window 约束的是**一次发送**，不是数组本身：

| 对象 | 受限制吗 | 说明 |
| --- | --- | --- |
| 发给模型的请求 | **受** | system + messages + tools 加起来要装得下 |
| 本地 `messages` 数组 | 不受 | 理论上可以无限大 |
| 落盘日志 | 不受 | 只受磁盘限制 |
| `answerOf` 挑答案 | 不受 | 只读文本，不算 token |

**代码证据**：工具结果追加处（`loop.ts:341-344`）**没有任何窗口检查**：

```typescript
messages.push({ role: "assistant", parts: result.parts });
const { results, ends } = await runCalls(...);
messages.push({ role: "tool", results });     // ← 追加完，直接进下一轮
```

窗口检查只有一处，在**循环开头、发请求之前**（`loop.ts:205`）。

**推论**：如果这一轮之后直接 return（不再发请求），超窗也就不存在了——不发就不用管装不装得下。

所以日志里能看到这种现象：

```text
早期步骤的完整表格还在（当时没超窗，从没被裁）
中间某条反而变成 [e1] 指针（超窗那一刻它最老）
```

**被裁的不是"最大的"，是"超窗时最老的"。**

要维持的错觉是"任何时候 messages 都不能超窗"——实际是"**要发送的那一刻才不能超**"。

</details>

**题 8 ★★** 为什么裁剪跳过最后一条 tool 消息？

<details>
<summary>参考答案</summary>

**因为模型还没看过它。**

```text
第 N 步：模型说要调工具
        ↓
        工具执行，结果成为最后一条 tool 消息
        ↓
第 N+1 步发送前：fitToWindow
```

如果这时裁成指针，模型下一步看到的是：

```text
[e1] get_us_closes
[cut to fit the context...]
```

它刚请求的数据一条没看到。想用得再调一次 `evidence("e1")`，**白费一步**，而且取回后又会变成新的最后一条、又被保护，形成循环。

注意跳过的是**整条消息**，不是单个结果。

</details>

**题 9 ★★★** 有人说"删 tool 消息会破坏配对，所以只能改内容"。这句话哪里不准确？

<details>
<summary>参考答案</summary>

**配对是单向声明，且只依赖 `callId`。**

```text
assistant: tool-call(callId=c1)   ← 声明
        ↓
tool:      callId=c1              ← 应答
```

四种操作的真实后果：

| 操作 | 后果 |
| --- | --- |
| 删整条 tool 消息 | 400（声明无应答） |
| 删 assistant 的 tool-call | 400（应答无声明） |
| 只改 tool 的 output | ✅ 完好 |
| 只改 assistant 的 text | ✅ 完好 |

**破坏配对的从来不是"动了哪一侧"，而是"动了 `callId`"。**

那为什么不裁 assistant？理由是**收益成本比**：它通常几百字符（低于 `minElidedChars=400`）、没有 evidence id（裁了不可回取）、某些模型的 reasoning 必须保留。

**结构上能做 ≠ 值得做。**

</details>

**题 10 ★★★** 面试官问："你要压缩历史，但历史本身就超窗口了，怎么压？"——压缩过程会不会破坏原始记录？

<details>
<summary>参考答案</summary>

这题考**你是否理解"压缩"的鸡生蛋问题**：要压的内容本身太大，怎么喂给摘要模型？

先说结论：**改的是副本，原历史一个字节都没动。**

```typescript
const copy = structuredClone(messages);      // 深拷贝
while (text.length > budget && elideOldest(copy) > 0) text = render(copy);
```

要压的历史本身可能塞不进摘要模型的窗口，所以先在副本上把大工具结果换成指针，再把精简后的文本交出去。

原历史、会话日志、evidence store 全都不动。

**关键差别**：摘要模型只有一次 `complete()` 调用、不带工具，所以它看得到指针但**打不开**。

```text
主 agent：知道指针 + 能取回
摘要模型：知道指针 + 不能取回 → 纪要里只能写"做过什么"
```

</details>

**题 11 ★** 面试官问："跨轮压缩什么时候触发？阈值为什么设在窗口一半？"

<details>
<summary>参考答案</summary>

这题考**阈值的合理性**。答"超了就压"是及格，"为什么是一半"才是加分。

```typescript
export function compactionPlan(history, question, window, measured?) {
  if (!history.length || (measured ?? tokens(history)) + tokens(question) <= window / 2)
    return undefined;
  ...
}
```

**两个条件任一成立就不压**：

```text
history 是空的                           没有历史可压
历史 + 新问题 ≤ 窗口一半                  装得下，不用压
```

注意算式里加了 `tokens(question)`——**要算上即将到来的新问题**，不只是已有历史。否则可能出现"压完刚好又满"的情况。

阈值设一半而不是 90%，三个原因：

```text
① 压缩完还要跑这一轮，留增长空间
② 摘要本身要占 window/4（summaryTokens 上限）
③ 上下文太满时模型表现下降，不是"装不下才变差"
```

第 ③ 条最容易被忽略：即使窗口没满，塞得太满也会让模型注意力分散。**质量下降是渐进的，不是到某个点才崩。**

`measured` 优先于估算：它是"模型上次实际数出来的 inputTokens"，比 `chars / 2` 准。

</details>

**题 12 ★★** 面试官问："要压缩的内容装不下摘要模型的窗口，你的降级策略是什么？"

<details>
<summary>参考答案</summary>

这题考**降级策略的分层**。一上来就说"截断"，会被追问"为什么不先试无损的"。

```typescript
let text = render(copy);
while (text.length > budget && elideOldest(copy) > 0) text = render(copy);            // ①
while (text.length > budget && shortenLongest(copy, text.length - budget)) text = render(copy);  // ②
if (text.length <= budget) return text;                                               // 够了就走人
return `${头}${marker}${尾}`;                                                          // ③
```

```text
① elideOldest     大工具结果 → [e1] 指针（损失最小）
② shortenLongest  最长文本中间截断，保首尾
③ 整段掐掉中间     保头（背景）和尾（最新）
```

**顺序的理由**：先做损失最小、可恢复的那种。`elideOldest` 对主 agent 无损（能按 id 取回），截断和掐中间都是不可恢复的。

**不会全部执行。** 每一步都是 `while` + 最后那个 `if`：

```text
① 裁完装得下 → 直接 return，②③ 全不执行
① 不够、② 够了 → return，③ 不执行
①② 都不够    → 才走 ③
```

**实际大概率一步都不走**：

```text
触发压缩时历史才刚超窗口一半（>50%）
摘要预算 budget 通常是窗口的 3/4 左右
两者一减，往往装得下 → 第一个 while 条件就不成立
```

**三步是兜底路径，不是常规路径。**这一点和 compaction 本身一样——都是"装不下才动"。

##### 面试时这样收尾

> "降级分三层，损失递增：先换指针（可恢复）、再截断文本、最后整段掐中间。顺序不能反，因为一旦截断就不可恢复了。但实际跑起来大概率一层都不用——触发压缩时历史才刚超一半，摘要预算又有四分之三，往往装得下。"

</details>

### 18.3 子 agent 与多 agent（第十章）

**题 13 ★** 子 agent 的主循环代码和主 agent 是同一份吗？靠什么区分？

<details>
<summary>参考答案</summary>

**同一份 `runAgent()`。而且代码里没有任何 `if (isMainAgent)` 之类的判断——差异全在参数内容里。**

```typescript
export async function runAgent(
  spec: AgentSpec,
  brief: string,
  deps: AgentDeps,
  history: readonly Message[] = [],
): Promise<AgentOutcome>
```

两处调用长什么样：

```typescript
// 主 agent（engine.ts:372）
return runAgent(
  mainSpec,                    // 全套工具
  asked,                       // 用户原话
  { ...deps },
  this.history,                // ← 传了会话历史
);

// 子 agent（delegation.ts:226）
runAgent(
  child,                       // 只有该 agent 配置的工具
  briefWith(brief, given),     // 主 agent 写的任务简报
  { ...deps },
                                 // ← 第四个参数没传，用默认值 []
);
```

**注意最后一个参数**：子 agent 完全没传 `history`，用的是签名里的默认值 `[]`。

这就是"从零开始"的全部实现——**一行默认值 `[]`。**

四个参数各自的差异：

| 参数 | 主 agent | 子 agent | 后果 |
| --- | --- | --- | --- |
| `spec.tools` | 全部工具 | `agentFile.tools` 白名单 | 子 agent 只能调配给它的 |
| `brief` | 用户原话 | `briefWith(brief, given)` 转述 | 子 agent 只看到被要求做的事 |
| `history` | `this.history` | 不传 → `[]` | **主 agent 记得前几轮，子 agent 不记得** |
| `deps.spentTokens` | 自己的计数 | `this.options.spentTokens` 复用父级 | 子 agent 花的 token 累加到主 agent |

`deps` 里还有两个容易忽略的差异：

```typescript
// ① emit 加了一层关闭开关（见 10.5）
emit: (event) => { if (!this.closed) emit(run, main, event); }

// ② cacheKey 带 agent 名，不同 agent 的缓存互不干扰
cacheKey: cacheKeyOf(this.options.session, agentFile.name)
```

**为什么这样设计**：如果写成 `runMainAgent()` 和 `runSubAgent()` 两个函数，会有 90% 代码重复，而且以后改循环逻辑要改两处、容易漏。现在是一个函数：

```text
想加个新 agent？  改 spec 文件，不改循环
想改循环逻辑？    改一处，全生效
```

这叫**"靠数据区分行为"，不是"靠类型区分"**。

类比：同一个 `cook(recipe, ingredients, kitchen)`，做中餐还是西餐取决于传什么，`cook` 本身不关心菜系。

**一句话**：没有 `if (isMain)`，只有 `history` 传不传——**所有差异都是参数内容的差异，不是分支**。

</details>

**题 14 ★★** 模型能不能调用一个没分配给它的工具？为什么？

<details>
<summary>参考答案</summary>

**不能。**三层挡住，缺一层都漏：

| 层 | 机制 | 模型撞上会怎样 |
| --- | --- | --- |
| ① schema 不发给它 | 请求里的 `tools` 只含白名单 | **根本不知道有这个工具**，连名字都没见过 |
| ② registry 查不到 | 子 agent 用的是新建的 `ToolRegistry` | 就算从新闻文本里猜出名字硬传，返回 `no such tool` |
| ③ `run_agent` 只认名字 | 跨 agent 唯一通道，参数是 `{agent: "macro"}` | 模型不能指定"给我加个 statements 工具" |

第 ① 层最关键，也最容易被忽略：**这是"看不见"，不是"看得见但不让调"。**

```text
看得见但不让调   → 模型会反复尝试、浪费步数
看不见           → 模型压根不会去想
```

第 ② 层的实现（`delegation.ts`）：

```typescript
const registry = new ToolRegistry([
  ...this.dataTools.filter((tool) => agentFile.tools.includes(tool.name)),
  ...this.options.core,
]);
```

**新建一个，只装该 agent 的工具。**主 agent 的 registry 和它没有任何继承关系——两个 registry 是平行的两份。

**但要说清这层是什么**：它是**能力裁剪**，不是权限沙箱。

```text
它保证：quant agent 调不到 statements（因为没配）
它不保证：quant 用配给它的工具去查了它不该查的数据
```

后者要靠数据层（归属校验、角色过滤），不是这一层的事。

</details>

**题 15 ★★★** 面试官问："子 agent 自己跑完和主 agent 超时强制收尾，这两件事同时发生会怎样？"

<details>
<summary>参考答案</summary>

这题考**并发收尾的幂等性**。答"有 try/catch 就安全了"是错的——try/catch 防的是崩溃，防不住重复记账。

**先看清竞争场景**：子 agent 结束有两条路。

```text
路径 A：子 agent 自己跑完   → settle() 发 agent.completed
路径 B：主 agent 时间到了    → close() 发 agent.cancelled
```

`t=59.8s` 子 agent 返回，`t=60.0s` 定时器到点——**两条路都可能成立，但只能有一条生效**。否则会出现：

```text
运行记录里同一个 run 两条（一条 completed 一条 cancelled）
前端在"已完成"之后又收到"已取消"
统计时任务算两次，成本和成功率都失真
```

**谁先 `delete` 成功谁收尾，另一个拿到 `false` 直接退出。**

```typescript
if (!this.unfinished.delete(run)) return { status: "cancelled", ... };
```

Map 的 `delete` 只会成功一次，这是"恰好结束一次"的保证。

具体走法取决于谁先进事件循环：

```text
子 agent 先进 → 发 agent.completed，close 发现已无此项
close 先进   → 标 cancelled，子 agent 后来拿 false，不发事件、不写记录
```

**后一种情况下子 agent 干完了活，但结果不被计入**——在主 agent 眼里它已被取消。

`close()` 还会设 `closed = true`，之后所有迟到事件被静音。

##### 面试时这样收尾

> "关键在于收尾的幂等性。子 agent 有两条结束路径——自己跑完、或者被主 agent 超时收尾。我用一个 Map 当仲裁者，`delete` 的返回值保证只有一个能成功，后到的直接退出。另外 `close()` 之后设一个 `closed` 标志，把迟到的事件全部静音，避免污染已经结束的流程。"

**加分点**：提"后到的子 agent 干完了活但不计入"——这说明你想过这种边界情况，而不是只看了正常路径。

</details>

**题 16 ★★★** 双向交互型多 agent（如多空辩论）最大的风险是什么？为什么"多几个 agent 互相看"反而不安全？

<details>
<summary>参考答案</summary>

**错误会传染，而且被"加确认"。**

```text
A 编了一个数据
    ↓
B 读到后引用它作为反驳依据
    ↓
裁决者看到"双方都认可这个数"
    ↓
幻觉被写进结论，还带着"多方确认"的可信度
```

**看起来更严谨，实际上给错误加了背书。**辩论类拓扑的设计前提就是"互相采信对方的话"，所以这个风险是结构性的。

真正的防线不是加 agent，而是：

```text
关键事实必须有可回溯出处（evidence id）
没出处的说法，不管几个 agent 同意，都只能标"未证实"
```

其他代价：上下文是 `O(N × M)` 乘法、成本不可预测（收敛是开放问题）、日志变成有环图难定位、延迟必须串行叠加。

</details>

**题 17 ★★** 什么情况下该用多 agent？最常犯的错误是什么？

<details>
<summary>参考答案</summary>

这题考**判断力**，不是记结论。拆成多个 agent 有三种合理理由，一条都拿不到就是净亏：

| 理由 | 解决什么 |
| --- | --- |
| **上下文隔离** | 中间数据太大，不该进主线 |
| **并行** | 维度独立，延迟能省 |
| **工具隔离** | 每个角色只用该用的工具，减少误选、缩小暴露面 |

**三者不能互相替代。**但要注意强弱——如果**只有工具隔离**一条成立，那用 skill 更划算：skill 就是把流程拼进 prompt，不多开一次模型循环。本仓库的 `specs/skills/` 下 16 个 skill 就是这种轻量做法。

真正值得拆的两类场景：

```text
① 维度天然独立、可并行 + 上下文需要隔离
② 需要对抗性检验，且错误代价极高（必须配人工终审兜底）
```

**最常犯的错：把"角色分工"当理由。**

```text
"我们有分析师、风控、交易员三个人" → 做三个 agent   ← 错
```

如果三个角色输出互不依赖、不需要对抗，一个 agent 顺序做完成本更低、错误更少、调试更容易。

**应该由"上下文隔离的必要性"驱动，不是"看起来像团队"。**

</details>

### 18.4 工具层（第十二章）

**题 18 ★★** 面试官问："工具执行失败了，你怎么把错误告诉模型？"——直接回一句"失败了"行不行？

<details>
<summary>参考答案</summary>

这题考**"错误信息写给谁看"**这个认知。答"分六类"只是罗列，答出"为什么必须分"才是重点。

##### 先想清楚：这句错误是谁在读

```text
给人看的错误：  500 Internal Server Error
               人看得懂，但模型拿着它做不了任何事

给模型看的错误：参数 amount 应为整数，你传了"一百"，改成 100 再调
               里面带着下一步动作，模型才能自纠
```

**agent 里的错误信息是喂给模型的输入，不是给人看的日志。**判断分类粒度只能用一把尺子：

> 两类错误，模型看到之后会做同样的事吗？
> 会 → 不该分。不会 → 必须分。

##### 按这把尺子分，是四组不是六类

```text
① 调用错了     unknown_tool / invalid_arguments   → 模型能自己改
② 不该继续了   cancelled / refused                → 别重试
③ 环境问题     failed                             → 可以退避重试
④ 数据问题     data_*                            → 要细分"真没有"和"取不到"
```

四组后面是四种**完全不同的决策**：

| 组 | 模型该做什么 | 统一报"失败"会怎样 |
| --- | --- | --- |
| ① 调用错 | 改参数或换工具，立刻重试 | 不知道错在哪，只能瞎改 |
| ② 不该继续 | 停，别再试 | 重试一个被取消/拒绝的请求，纯浪费 |
| ③ 环境 | 等一会儿再试 | 立刻重试，继续撞墙 |
| ④ 数据 | 换源，或如实报告 | 见下面 |

##### 第四组为什么必须再细分

这是全题最值钱的一点，因为**前三个组分错只是浪费步数，这一组分错会让结论变错**。

```text
no_data             这只标的确实没有这个字段
                    → 模型该说"没有"，不要编、不要重试

every_source_failed 数据源故障（长桥、雅虎都挂了）
                    → 模型该说"本次未取到"，可以建议重试
```

搞混的后果：

```text
接口超时被报成"没数据"
    ↓
模型推断"这家公司不披露财报"
    ↓
写进投资结论
```

**这是事实性错误，不是效率问题。**"没有财报"和"这次没请求到"在投资判断里是两件事。

##### 一个具体例子：补一句格式，省两轮

你实际撞到过这个（`calc` 参数写错）：

```text
改前：calc: unexpected "{"
改后：calc: unexpected "{". Write it as {"expression": "(a - b) / b * 100", "values": {...}}
```

**只是补了一句正确格式，模型就从"再试两轮"变成"一轮改对"。**

那次任务子 agent 只有 12 步，两次失败等于浪费 1/6 配额。这就是"错误信息质量"的量化代价。

##### 面试时这样收尾

> "核心认知是：agent 的错误信息是给模型读的，不是给人读的。所以分类的唯一标准是'模型看到之后会做什么'——会做同样事的错误不该分，会做相反事的必须分。比如'确实没数据'和'数据源挂了'看着像一回事，但模型该做的事完全相反：一个该如实说没有，一个该说本次没取到。搞混了直接导致结论错误。"

##### 加分点

能说出"错误信息要包含下一步动作"，比记住六个字符串有用得多。这也是为什么 `calc` 的 `ToolRefusalError` 里要拼一个 `HINT`——**报错本身就是模型的文档。**

</details>

**题 19 ★★** 为什么要把 `no_data`（确实没数据）和 `every_source_failed`（接口挂了）分开？

<details>
<summary>参考答案</summary>

因为**模型该做的事完全不同**：

```text
no_data             这只标的确实没有这个字段
                    → 如实说"没有"，不要编，也不要重试

every_source_failed 数据源故障
                    → 说"本次未取到"，可以建议重试或换时间
```

把"接口挂了"报成"没数据"，后果是**模型直接给错结论**。

举个投资场景里的具体差别：

```text
"没有财报数据"      → 模型推断"这公司可能不披露"，写进结论
"接口超时没请求到"  → 模型知道是技术问题，会说"本次未取到"
```

前者是**事实性错误**，后者只是**信息缺失**。在投资判断里这两件事的重量完全不同。

`every_source_failed` 还能带上是哪几个源失败了：

```text
after: ["longbridge", "yahoo"]
```

这样模型知道"是长桥和雅虎都挂了"，而不是"这个数据不存在"。

**通用原则**：错误分类的粒度，决定了模型纠错的准确度。分类越粗，模型越只能靠猜。

</details>

**题 20 ★★★** `calc` 的 schema 是 `{ expression: z.string() }`，模型传了 `{"dd": (last / 759.66 - 1) * 100}`。schema 校验会拦吗？该在哪一层拦？怎么改更好？

<details>
<summary>参考答案</summary>

**schema 拦不住**：`expression` 确实是字符串，`z.string().min(1)` 完全满足。它死在更后一层的 `evaluate()`，报 `unexpected "{"`。

这揭示一条通用规律：

```text
凡是"内容有语法类型"的字段（SQL、表达式、正则、Cron），
schema 只能当第一道筛子，真正的报错在业务层
```

**更好的改法**：把正确格式写进报错里。

```typescript
const HINT = '. Write it as {"expression": "(a - b) / b * 100", "values": {"a": 644.16, "b": 759.66}} — ...';
if ("error" in result) throw new ToolRefusalError(`calc: ${result.error}${HINT}`);
```

因为**模型不会去读文档，报错就是它唯一的文档**。只报 `unexpected "{"`，实测要浪费两轮步数配额。

</details>

### 18.5 重试与会话（第十三、十四章）

**题 21 ★★** 面试官问："你的 agent 调模型失败了怎么重试？"——你会怎么答？为什么不能简单地 `while (retry < 3)`？

<details>
<summary>参考答案</summary>

这题考的是**设计判断**，不是记 API。答的时候按"问题 → 为什么朴素方案不行 → 怎么设计 → 边界"来讲。

##### 先回答"为什么不能简单重试"

因为**模型调用失败不是一种失败，是四类完全不同的失败**，而朴素重试对其中两类是"必然再失败"：

| 失败类型 | 朴素重试的后果 | 真实代价 |
| --- | --- | --- |
| 网络超时 / 限流 | 立刻重发，继续撞墙 | 浪费配额，可能被封 |
| **上下文超限** | 原样重发，**输入没变，必然再失败** | 白烧一次全量 input |
| **输出被截断** | 原样重发，**上限没变，必然再截断** | 白烧一次全量 output |
| 空回复（推理吃光） | 原样重发，可能还是空 | 同上 |

关键认识：

```text
重试的前提是"再试一次可能成功"。
如果失败的原因在请求本身（太长、上限太小），
原样重发 100 次也是同一个结果。
```

那个 156 秒的 QQQ 任务，输入动辄几万 token。**一次无效重试的钱，可能比一次有效调用还贵。**

##### 所以设计上要做的第一件事：把"判断"和"执行"分开

```text
不写成：  while (失败) { 重发 }
写成：    失败 → 问"这次该做什么" → 按答案执行
```

这个"问"是一个纯函数（`recover()`），它**只看失败原因和已经试过什么**，返回一个动作：

| 动作 | 什么时候 | 做什么 |
| --- | --- | --- |
| `done` | 成功了 | 收下结果，退出 |
| `backoff` | 网络错、限流 | 等 ms 毫秒再发（同一个请求） |
| `compact` | 上下文超限 | **先压缩历史**，再发 |
| `regenerate` | 输出截断、空回复 | **改大输出上限**再发 |
| `fatal` | 没救了 | 放弃，把错误交给上层 |

**为什么分离**：判断逻辑是纯函数，可以单测、可以复现，不用真的调模型。执行逻辑只有一处，改起来不散。

##### 第二件事：每种恢复只做一次

```typescript
type Tried = { backoffs: number; regenerated: boolean; compacted: boolean };
```

`backoffs` 是计数（网络抖动可以退避两三次），另两个是**布尔，只做一次**。

为什么必须限次，举个具体例子：

```text
假设 compact 可以反复做
  → 压缩一次，还是超
  → 再压，还是超（因为 system prompt 本身就占了一半）
  → 一直压一直失败，每轮都在烧钱

限一次：压完还超 → 说明这条路走不通 → fatal，让用户知道"这个任务超出模型能力"
```

**"每种只做一次"不是保守，是把"试过了"变成可判断的事实。**

##### 第三件事：失败也要记账

```typescript
// 失败尝试的 usage 也要累加
addUsage(usage, result.usage);
```

否则预算会算少一半——**你以为还剩 5 万 token，实际已经花了 10 万。**

##### 一个加分点：不是所有截断都该重试

```typescript
const cut = attempt.finish === "length" && attempt.calls === 0 && (blank || allowed.unseen === true);
```

| 场景 | 该重试吗 | 为什么 |
| --- | --- | --- |
| 流式 step 写到一半被截 | ❌ | 已生成的部分对用户有价值，重来可能一样截 |
| 一字未写、reasoning 吃光 | 看情况 | 只有上限还没到模型天花板才翻倍 |
| 摘要类（`unseen=true`）被截 | ✅ | 摘要必须完整才有用 |

**"截断了就重试"是错的**——要问"重试能解决问题吗"。

##### 面试时这样收尾

> "所以我的重试不是 retry 循环，是**决策与执行分离**：一次失败先判断属于哪类、该做什么动作，再执行。四类失败四类对策，每种恢复只做一次，失败尝试的 token 也要记账。特别地，'上下文超限'和'输出截断'这两类，朴素重试必然再失败，是纯粹烧钱。"

**这套答法比背五个动作名有价值得多**——它体现的是判断力，而不是记忆力。

</details>

**题 22 ★★** 面试官问："模型输出被截断了，你都怎么处理？"——是不是一律提高上限重试？

<details>
<summary>参考答案</summary>

这题考**"什么时候该重试"的判断力**。答"一律重试"会被追问"重试能解决问题吗"。

**不一定。** 看 `recovery.ts:53-61`：

```typescript
const blank = !attempt.text.trim() && attempt.calls === 0;
const cut = attempt.finish === "length" && attempt.calls === 0 && (blank || allowed.unseen === true);
```

| 场景 | 会重试吗 |
| --- | --- |
| 流式 step 写出一部分被截 | ❌ 不重试，保留已生成部分 + 提示 |
| 一字未写（reasoning 吃光） | 只有 `outputTokens < outputCeiling` 才翻倍 |
| 摘要类（`unseen=true`）被截 | ✅ 翻倍重试一次 |

还有一个反直觉的默认值：普通 step 上限 32,768 ≥ ceiling 16,384，**默认配置下连空输出通常也不重试**。

</details>

**题 23 ★★** 面试官问："输出长度上限是在哪一端生效的？agent 收到超长文本会自己截吗？"

<details>
<summary>参考答案</summary>

这题问的其实是三件事，混在一起就说不清。先拆开：

```text
① 上限值谁定的？         agent（本地配置）
② 谁负责停下不生成？      两种可能：provider 停下，或 agent 自己切流
③ 已经生成的会不会再截？  不会，没有"收完整段再裁"这回事
```

**答案：上限由 agent 定；谁负责停取决于 provider 是否支持传上限；已经流出来的内容一律不二次裁剪。**

##### 为什么会有"agent 自己截"这种奇怪的设计

正常情况：agent 在请求里带 `maxOutputTokens: 16384`，provider 生成到 16384 token 就停，返回 `finish_reason: "length"`。**provider 端截断**，干净利落。

但有些 route 不吃这个参数（代码里 `chatgpt.ts:91` 就设了 `sendOutputCap: false`）。这时候如果不管，模型会一直说到它自己的上限——可能是 32K 甚至更多，**直接爆掉 agent 的预算**。

所以 agent 只能自己在客户端兜：

```typescript
// ai-sdk.ts:91
const bound = sendOutputCap ? undefined : request.maxOutputTokens;
```

`sendOutputCap = true` → `bound = undefined` → 客户端不管，交给 provider。
`sendOutputCap = false` → `bound = 16384` → 客户端自己数。

##### 客户端怎么"数"和"停"

```typescript
let written = 0;

const allowed = (text: string) => {
  if (bound === undefined) return { kept: text, reached: false };
  // 剩余额度换算成字符数（charsPerToken 是个粗估，比如 2）
  const room = Math.max(0, Math.floor((bound - written) * CONTEXT.charsPerToken));
  const kept = text.slice(0, room);           // ← 超出部分直接丢掉
  written += kept.length / CONTEXT.charsPerToken;
  return { kept, reached: text.length >= room };   // ← 刚好用完 = 到达上限
};
```

在流式循环里，**每收到一个 delta 就调一次**：

```typescript
case "text-delta": {
  const { kept, reached } = allowed(part.text);
  if (reached) {
    ended = true;
    cut.abort();          // ← 主动切断流，不再往下读
  }
  if (kept) yield { type: "text", text: kept };
}
```

关键三点：

```text
① 按 delta 增量计数，不是等收完再算
② 到达上限立刻 cut.abort()，让 provider 也停（省它的 token）
③ 额度用完时可能只有半个字，slice(0, room) 直接切在字符边界
```

##### 切断了怎么告诉上层"这是被截断的"

provider 被 abort 了，不会返回正常的 `finish` 事件。所以客户端**自己合成一个**：

```typescript
const lengthFinish = (): ModelChunk => ({
  type: "finish",
  reason: "length",                                    // ← 关键：伪装成正常截断
  usage: { inputTokens: promptTokens, outputTokens: Math.ceil(written) },
});
```

这样上层的 `loop.ts` 完全看不出差别——它只判断 `result.finish === "length"`，然后走同一套 `recover()`。

**这就是"边界归属可以变化，但对外语义必须一致"的具体做法。**

##### 为什么一定要"边生成边截"，不能收完再裁

看起来"先收完再 `slice(0, N)`"更简单，但有三处不对：

| 理由 | 说明 |
| --- | --- |
| **钱** | provider 按 output token 计费。收完再裁，那 32K 已经付过钱了 |
| **时间** | 生成 32K 比生成 16K 慢一倍，用户白等 |
| **上下文** | 收完的内容会进 messages，下一轮还得再裁一遍 |

`cut.abort()` 是**主动止损**：provider 那边一收到断开就停止生成，不产生后续 token 的费用。

##### 一个容易忽略的细节：这个上限不是"想多大就多大"

```text
agent 想要 16384
   ↓
provider 可能有自己的硬上限（比如 8192）
   ↓
取 min(agent 上限, 模型上限)
```

所以 `recover()` 里"截断了就翻倍上限"这个动作是有天花板的：

```typescript
regenerate: maxOutputTokens * 2
   ↓
但不能超过模型能力上限
```

翻到天花板还截断 → 说明这不是上限问题，是**任务本身需要更长的输出**，该 `fatal` 或改用分段策略。

##### 面试时这样收尾

> "上限值是 agent 定的，但'谁来停'有两种情况。绝大多数 provider 支持在请求里带 maxOutputTokens，它生成到那儿就停，返回 finish_reason=length。但有些 route 不吃这个参数，这时 agent 必须在客户端兜：流式每来一个 delta 就按 charsPerToken 折算累加，到达上限立刻 abort 流，并且自己合成一个 finish=length 事件，让上层看不出差别。绝不会收完整段再截——因为那 32K 的 token 已经付过钱了。而且这个上限有天花板，翻倍重试翻到头还截断，说明问题不在上限。"

##### 加分点

能说出"**abort 是为了省 provider 的钱，不只是省自己的时间**"，以及"**合成 finish 事件让上层无感**"，这两句分别体现了成本意识和对抽象边界的把握。

</details>

**题 24 ★★★** 会话恢复为什么只认 `commit` 记录，不认 `event` 记录？

<details>
<summary>参考答案</summary>

因为**崩溃时留下的半截对话不该进历史**。

文件里有两类记录，都是 append-only：

```text
event   每个动作都记：模型开始、工具调用、文本增量…（给展示和审计用）
commit  一轮结束时的状态变更（恢复的唯一依据）
```

**如果按 event 恢复会怎样**：

```text
用户在等的过程中进程被杀
    ↓
event 里有：user 提问 + assistant 写到一半的文本 + 两个工具结果
    ↓
按 event 恢复 → 这段"说到一半"成了正式历史
    ↓
下一轮模型看到自己说到一半，会接着半句话往下说
```

**只认 commit** 保证：要么整轮完成，要么整轮不算。

```text
崩溃前没 commit → 那一轮完全丢弃，用户重新问
崩溃前有 commit → 那一轮完整恢复
```

这是**事务性**的思路：commit 就是 commit point。

`commit` 存的是增量而不是全量：

```typescript
{ replaced: [...], added: [...] }
```

所以文件是 O(n) 而不是每轮存一份全量快照。`replaced` 字段正好服务于压缩——压缩后的历史替换哪几条，记在这里。

**为什么还能展示半截对话**：event 记录还在，前端可以显示"上次到这里中断了"，只是它不参与模型上下文。

</details>

### 18.6 综合推演

**题 25 ★★★** 你 fork 里的 `start.sh` 报 `node_modules/.bin/bun: No such file or directory`。可能是哪些原因？按可能性排序。

<details>
<summary>参考答案</summary>

按可能性排序：

```text
① 从没装依赖 —— node_modules 整个不存在（最可能）
② 装了但用了 --ignore-scripts —— bun.exe 只有 450 字节占位，需再跑
   node node_modules/bun/install.js
③ 装依赖时镜像源缺包 —— 报 E400 之类的网络错误，装到一半失败
```

第 ③ 条在这个仓库真的踩过：`package-lock.json` 里 4 条 longbridge 相关包指向 `registry.npmmirror.com`，那个源返回 302 导致 `npm ci` 失败。改用官方源 `--registry=https://registry.npmjs.org` 才行。

**排查顺序**：先看 `ls node_modules/.bin/bun` 是否存在 → 存在则试执行看是不是占位 → 都不是再查 lockfile 的 resolved 地址。

</details>

**题 26 ★★★** 一次 QQQ 分析任务跑了 156 秒、4776 字，中途 `calc` 失败了两次。这些失败会影响最终答案吗？会影响什么？

<details>
<summary>参考答案</summary>

**不影响答案正确性，但消耗预算。**

工具失败会作为 `tool` 消息回灌给模型（`loop.ts:344`）：

```typescript
messages.push({ role: "tool", results });
```

模型下一轮看到 `calc: unexpected "{"`，自己改参数重试。**路径断了，结论没断。**

真正被消耗的是三样：

```text
步数   子 agent 只有 12 步，连错 3 次就少 1/4 配额
token  失败尝试的 token 也计入 usage（钱已经花了）
时间   每次重试都要等一次完整模型往返
```

**注意失败那次的输出内容不入上下文**：错误分支在 `messages.push` 之前就 `continue` 了，所以上下文不会被错误文本污染。但 usage 照样累加——**钱花了，账要记**。

**这就是"报错要给出正确格式"的价值**：

```text
只报 unexpected "{"           → 模型要自己想两轮才改对
带上 {"expression": "...", "values": {...}}  → 下一轮直接照抄
```

代价可以用具体数字感受：那次任务 156 秒、12 步上限，**两次失败等于浪费了 1/6 的步数预算**。

**更根本的应对**：在 schema description 里就写清楚正确形态（不只是报错时提示），让第一次调用就少出错。

</details>

**题 27 ★★★** 如果有人问"这个 agent 为什么不用 RAG"，你怎么判断该不该用？

<details>
<summary>参考答案</summary>

先分**它要回答什么问题**：

| 问题类型 | 该用什么 |
| --- | --- |
| 最新价格、宏观读数 | **工具直查**，不是 RAG（数字要精确、要带日期） |
| 历史上类似情形我们当时怎么写的 | **RAG**（需要语义检索历史文本） |
| 比昨天、算分位数 | 时序库 + 模板，RAG 是杀鸡用牛刀 |

**判据**：RAG 解决的是"知识不在上下文里、且是文本形态、且需要按语义找"。数值类查询用 RAG 反而引入不确定性——检索可能召回错的那一期数据。

**本仓库的选择**：宏观和行情都走工具直查（`macro_series`、`price_history`），没有向量库。这不是"没做"，是"不该做"。

</details>

### 18.7 架构设计：考取舍，不考实现

18.1-18.6 考"它怎么做的"。18.7 考**"为什么这么做、换一种会怎样"**——面试里区分"读过代码"和"能设计系统"的就是这部分。

答这类题不需要背代码，重点是**能说出两个方案各自的代价**。

---

**题 28 ★★★** 如果让你把这个 agent 从"单机 CLI"改造成"多租户 SaaS"，哪些设计要动？哪些不用动？

<details>
<summary>参考答案</summary>

这题考**架构分层意识**：能分清哪些是业务内核、哪些是部署外壳。

##### 先划一条线：哪些和"多租户"根本无关

```text
不用动（纯逻辑，与部署形态无关）
  loop.ts        主循环七步
  budget.ts      裁剪算法
  compaction.ts  压缩策略
  recovery.ts    失败分类与重试
  tools/*        工具实现

必须动（凡是碰"全局单例"和"本地文件"的地方）
  会话存储       从 <home>/sessions/ 改成按租户隔离的库表
  凭证           从 .env 改成按租户的 KMS/密钥管理
  evidence store 从本地目录改成带租户前缀的对象存储
  预算计数       从进程内变量改成按租户+按 turn 的分布式计数
  限流           从"没有"补上按租户配额
```

**判据很简单**：这个模块有没有直接读写"全局唯一的东西"（文件路径、进程内存、环境变量）。

##### 三个最容易漏的点

**① 会话文件路径本身就是隔离边界**

现在 `sessions/<id>.jsonl` 是本地文件，`id` 是 UUID v7。多租户下必须变成：

```text
<tenant_id>/<session_id>.jsonl
```

而且**目录穿越**要防——如果 `tenant_id` 来自用户输入，`../` 就能跨租户读文件。这里必须用固定长度的内部 ID，不能直接用租户名。

**② evidence store 是隐式的跨租户泄漏点**

工具结果按 `e1`、`e2` 编号，编号是**每个 run 独立**的。如果两个租户的 run 编号撞了，而 store 又是全局的，就会互相覆盖或误取。

修法：store 的 key 必须带 `tenant + session + run` 前缀，`e1` 只是三元组里的最后一段。

**③ 预算是并发下的原子操作**

```typescript
spentTokens: () => usage.inputTokens + usage.outputTokens
```

现在是进程内累加。多实例部署时，两个请求同时在跑，各自读到的都是旧值，**配额会被超发一倍**。

要改成 Redis `INCRBY` 这类原子操作，或者用"预扣 + 结算"两段式。

##### 还有一个不能忘的：合规

```text
审计        谁在什么时候调了什么工具、取了哪只标的数据
留存        append-only 日志要能按租户导出、按租户删除（GDPR）
计费        每租户的 token 消耗要能对账
```

现在的 event/commit 双记录已经是 append-only 了，**这部分设计直接可用**——这正是当初把它设计成日志而非快照的收益。

##### 面试时这样收尾

> "分界线是'有没有碰全局单例'。内核——循环、裁剪、压缩、重试——完全不用动，因为它们只处理传入的参数。要动的是所有和'路径、进程内存、环境变量'有关的地方：会话存储要加租户前缀并防目录穿越，evidence store 的 key 要带三元组，预算计数要从进程内累加改成分布式原子操作。还有一个容易漏的：审计和计费需要新增，而现有的 append-only 日志设计刚好能复用。"

##### 加分点

能主动提"**目录穿越**"和"**配额超发**"这两个具体漏洞，比泛泛说"要加租户隔离"强很多——这说明你想过真实线上会怎么被打破。

</details>

---

**题 29 ★★★** 现在所有工具都是"取数"，如果加一个会**改变状态**的工具（比如按信号自动下单），架构上要加什么？

<details>
<summary>参考答案</summary>

这题考**从只读到有副作用，架构上跨了一个等级**。

##### 第一层：并发分组自动保护了，但只保护了一半

已经有 `parallelSafe` 机制：

```typescript
// 连续且 parallelSafe 才并发，遇到有副作用的就切开
[read_a]  [write_b]  [read_c, read_d]
```

所以下单工具只要标 `parallelSafe: false`，就不会和数据查询并发。

**但只解决了"同一轮内的并发"，还有三个更严重的问题。**

##### 第二层：重试会重复下单

`recover()` 里 `backoff` 是"等一会儿重发同一个请求"。对取数工具无害，**对下单就是重复执行**。

```text
第一次下单超时（其实成功了，只是响应丢了）
    ↓
backoff 重试
    ↓
下了两次单
```

这是分布式系统的经典问题，答案是**幂等键**：

```text
每次调用生成一个业务唯一键：hash(tenant + session + run + callId + 工具名 + 参数)
下单前先查这个键是否已执行
已执行 → 直接返回第一次的结果，不再下单
```

注意 `callId` 就在里面——**同一次工具调用的重试共享一个键，不同调用是不同键**。这正好对应你文档里"幂等三要素"那节讲的。

##### 第三层：必须有人工确认闸门

自动下单不能只靠 agent 判断。架构上要加：

```text
ask_user 前置     金额超过阈值 / 首次交易必须在工具内部强制中断
审批工具          下单返回 "pending_approval"，不是 "done"
状态机             pending → approved → executed / rejected
```

关键是**闸门放在工具内部，不放在 prompt 里**。放 prompt 里模型可以绕过（它可能"忘记"问），放工具里绕不过。

##### 第四层：审计要求变了

```text
取数失败    日志里记一条就够了
下单失败    必须能回答：谁批准的、依据哪些证据、当时的行情快照是什么
```

所以下单的 evidence 记录要比取数严格得多——**要记下决策时刻的完整输入**，而不只是返回结果。

##### 第五层：失败语义也变了

```text
取数失败  → 报错，让模型换源
下单失败  → 必须区分"确定没执行"和"不确定是否执行"
```

后者（网络超时但不知道成交没有）**不能简单重试，必须去对账**。这在工具设计上要求提供"查询订单状态"的接口。

##### 一句话总结

| 层 | 只读工具 | 有副作用工具 |
| --- | --- | --- |
| 并发 | `parallelSafe` 就够了 | 同样够，但必须标 false |
| 重试 | 随便重试 | **必须幂等键** |
| 确认 | 不需要 | **工具内强制闸门** |
| 审计 | 记结果 | **记决策时刻全量输入** |
| 失败 | 报错即可 | **区分未执行/不确定，需对账** |

##### 面试时这样收尾

> "从只读到有副作用，不是加个工具那么简单。并发层面 `parallelSafe` 已经够了，但重试会变成重复执行——必须加幂等键，键里要含 callId 让同一次调用的重试共享。更要紧的是确认闸门必须在工具内部而不是 prompt 里，因为 prompt 是可绕过的。最后失败语义变了：下单超时不能简单重试，得去对账查实际成交状态。"

##### 加分点

**"闸门放工具里而不是 prompt 里"**这句话能直接体现安全边界意识——所有靠提示词实现的安全约束，本质上都是建议而非强制。

</details>

---

**题 30 ★★★** 这个项目的 `routes.ts` 里很多能力是空数组（`statements: []`、`filings: []`）。为什么宁可返回"不支持"，也不接一个免费数据源兜底？

<details>
<summary>参考答案</summary>

这题考**对"静默降级"的判断**。答案是：**在金融场景里，错误的答案比没有答案危险得多。**

##### 先看代码怎么写的

```typescript
export const ROUTES = {
  statements: [],      // 财报
  filings: [],         // SEC 文件
  profiles: [],        // 公司概况
  ownership: [],       // 持仓
  corporateActions: [],
};
```

注释写得很直白：

> Those report unavailable rather than silently falling back to a foreign service.

##### 为什么不能兜底

因为**兜底数据源的口径和主源不一致，而模型不知道这件事**。

```text
主源：长桥（国内直连，中国会计准则/A股口径）
兜底：某个免费 API（美股口径，可能是未经审计的季度快报）

模型看到数字就当真，不会去问"这个数按什么口径算的"
```

具体会出什么事：

| 场景 | 兜底后果 |
| --- | --- |
| 营收口径不同（总营收 vs 净营收） | 毛利率算错 |
| 财年定义不同（自然年 vs 财年） | 同比对比错位 |
| 数据滞后（免费源常落后一个季度） | 当成最新财报用 |

**这些错误都不会报错，只会安静地给出错答案。**

##### 更根本的理由：能力边界应该是显式的

```text
返回"不支持" → 模型知道缺什么，会如实告诉你"这项数据本次取不到"
兜底        → 模型以为拿到了，写进结论
```

你文档里讲 `no_data` 和 `every_source_failed` 要分开，是同一个道理的前置版本——**这里更进一步：连"failed"都不给，直接说"我没这个能力"。**

##### 什么情况下可以兜底

有条件地可以，但必须满足三条：

```text
① 口径确定一致      同一套会计标准、同一套复权方式
② 能标注来源        结果里带上 "source: xxx"，让模型知道出处
③ 可降级可回退      主源恢复后能自动切回
```

三条缺一条，宁可空着。

##### 那什么时候该"补"而不是"空着"

判据是**这个能力对核心任务是否必需**：

```text
本仓库核心任务：ETF 走势判断 + 宏观环境
→ 需要：行情、宏观、情绪  ← 都接了
→ 不需要：财报、SEC 文件  ← 空着合理
```

如果哪天产品要回答"英伟达上季度毛利率"，那就**应该正经接一个口径明确的源**，而不是拿免费 API 凑。

##### 面试时这样收尾

> "空数组是主动的设计，不是没做完。金融数据最危险的错误是'不报错的错误'——口径不一致、财年错位、数据滞后，这些都不会抛异常，但会让结论彻底错。所以宁可显式说'没这个能力'，让模型如实告知用户，而不是拿一个免费源兜底。真要补，必须保证口径一致、标注来源、可回退。"

##### 加分点

能说出"**不报错的错误最危险**"，并把"能力边界显式化"和前面 `no_data` 分类联系起来——说明你把错误处理当成一条贯穿的设计原则，而不是零散技巧。

</details>

---

**题 31 ★★** 这个 agent 是长任务（几分钟、几十步）。如果拆成微服务，哪个环节最不该拆？为什么？

<details>
<summary>参考答案</summary>

这题考**对"状态耦合"的识别**。

##### 最不该拆的是：主循环 + 上下文管理 + 预算

这三者是同一个状态的不同视图，拆开就要处理**分布式一致性**，代价远超收益。

```text
loop.ts        持有 messages
budget.ts      读写 messages（裁剪）
compaction.ts  读写 messages（压缩）
```

它们之间传的不是"请求/响应"，而是**同一份可变数据**：

```text
budget 裁完 → messages 变了 → loop 下一步用的就是裁过的
compaction 压完 → messages 变了 → 下一轮全新开始
```

**拆成服务意味着每次裁剪都要把整个 messages 序列化传过去、改完传回来。**一次请求几十 KB 到几 MB，一个任务要传几十次。

##### 可以拆的是：工具执行

因为工具的边界天然清晰：

```text
输入：{ callId, name, args }
输出：{ output, evidence }
无共享可变状态
```

拆出去的好处：

```text
数据源凭据集中管理，不下发到 agent 进程
按数据源独立限流、独立扩容
某个源挂了不影响 agent 主进程
```

##### 判据：看"传的是消息还是状态"

| 环节 | 传递物 | 该拆吗 |
| --- | --- | --- |
| 主循环 | — | 核心，不拆 |
| 裁剪 / 压缩 | 整个 messages（读写） | **不拆**，共享可变状态 |
| 工具执行 | 单个调用（参数进、结果出） | 可以拆 |
| 会话存储 | 追加写 | 已经是独立存储 |
| 模型调用 | 请求/响应 | 可以拆（但没必要，本身就是 HTTP） |

##### 一个反例：为什么"拆模型调用"没意义

有人会说"模型调用也是网络请求，为什么不拆成独立服务"。因为：

```text
它本来就是 HTTP，再包一层服务只是多一跳，没有任何收益
真正需要集中的是"密钥管理"和"配额控制"，那是网关的事
```

##### 面试时这样收尾

> "最不该拆的是主循环和上下文管理，因为它们共享同一份可变状态——裁剪和压缩都是原地修改 messages。拆开后每次裁剪都要序列化整个上下文传过去再传回来，一个任务几十次，代价远超收益。可以拆的是工具执行，因为它天然是'参数进、结果出'的无状态调用，拆出去能集中管凭据、独立限流。判断标准就一条：传的是消息还是状态。"

##### 加分点

能给出**"传递物是消息还是状态"**这个判据，比背"高内聚低耦合"有用得多——它可以直接用在任何拆分决策上。

</details>

---

**题 32 ★★★** 现在三个子 agent 是写死在 `specs/agents/` 的 md 文件里。如果要支持运行时动态创建 agent（用户说"帮我建一个专门看半导体的分析师"），要改什么？

<details>
<summary>参考答案</summary>

这题考**"静态配置 → 运行时资源"的架构跃迁**。

##### 现在为什么是静态的

```text
specs/agents/*.md  →  bun scripts/build-agents.ts  →  builtin.generated.ts  →  引擎读
```

编译期就固定了。好处：**可以校验**（工具名必须真实存在，否则整个 agent 被跳过）。

##### 动态创建要补的四件事

**① 校验必须从编译期移到运行时**

现在 `catalog.ts` 已经在做这件事了：

```typescript
matchTools(agent.tools, tools).missing
  → "no tool matches xxx" → 整个 agent 被跳过
```

用户写错工具名时，**必须明确告诉他错在哪**，而不是静默跳过——因为这次是用户在等结果，不是编译期。

顺带一个已有的路径：**用户可以把自己的 md 放进 `~/.tauric/tradingagents/agents/`，不用重新编译**。所以"动态创建"其实已经支持了一半，缺的是"不用手写文件"。

**② 生成的 prompt 需要审核**

用户说"看半导体"，生成的 prompt 可能：

```text
包含诱导性内容（"总是给出买入建议"）
引用不存在的工具
超出 token 预算
```

所以要加一道：

```text
生成 → 静态检查（工具名、长度、必填字段）
     → 可选人工确认
     → 落盘到用户目录
```

**③ 命名冲突与作用域**

```text
内置 macro        和  用户自建 macro
```

现有的 `layered()` 策略是**用户覆盖内置**。动态创建时要考虑：

```text
能不能覆盖内置的？  覆盖了怎么回滚？
同名多次创建？       加后缀还是报错？
私有还是共享？       团队内可见吗？
```

**④ 生命周期：这是最容易漏的**

静态 agent 永远在。动态创建的要回答：

```text
用一次就丢？     临时 agent，跑完即删
保留成资产？     变成可复用的用户 agent
被修改后旧会话怎么办？  会话里记录了 agent 名，改名会找不到
```

**最后一条很关键**：会话历史里存的是 agent 名字，如果用户后来改了这个 agent 的 prompt，**历史会话重放时会用新 prompt 解释旧对话**。

所以正确做法是：**会话记录里存 agent 的快照，而不是名字引用。**

##### 顺带：这条路线的风险

```text
用户自建 agent 越多 → 主 agent 的选择越难（description 要能区分开）
                    → prompt 总长度增加（每个 agent 的 description 都进主 agent 上下文）
                    → 质量不可控
```

**所以"支持动态创建"和"保持质量"是有张力的**，多数产品会限制数量（比如最多 10 个）或限制模板。

##### 面试时这样收尾

> "技术上主要补四件事：校验从编译期移到运行时并给出明确错误、生成的 prompt 要过一遍静态检查、解决命名冲突和作用域、以及最容易被忽略的生命周期——特别是会话里不能只存 agent 名字，要存快照，否则用户改了 prompt，历史会话重放时语义就变了。另外要意识到这条路有天花板：agent 越多，主 agent 的选择越难，prompt 也越长，所以通常要限制数量。"

##### 加分点

**"会话要存快照而不是名字引用"**——这是配置版本化的经典问题，能主动提出来说明你想过演进兼容性。

</details>

---

**题 33 ★★** 这三个子 agent（macro / quant / risk）的划分依据是什么？如果让你重划，会怎么分？

<details>
<summary>参考答案</summary>

这题考**拆分维度是否自洽**，是开放的，重点在论证过程。

##### 现在的划分依据：按"数据来源 + 分析方法"

```text
macro   读 FRED/财政部序列，做利率、通胀、就业、信用的宏观视角
quant   读日线/分钟线，算收益、波动、回撤、相关性、技术指标
risk    读同样的行情，但目的是尾部风险、集中度、事件风险
```

三个特征：

```text
① 数据源基本不重叠（macro 用 FRED，quant/risk 用行情）
② 工具集不同（macro 有 macro_series，另两个没有）
③ 需要各自的上下文空间（macro 会取 40 多次序列）
```

**所以它满足拆分的三条理由：上下文隔离 ✅ 并行 ✅ 工具隔离 ✅**（见 10.6 的判据）

##### 但也有一处含糊：quant 和 risk 重叠

```text
quant  tools: [quote, price_history, news]
risk   tools: [quote, price_history, news]     ← 完全一样
```

两者**工具集完全相同，数据源相同**，区别只在"看的角度"——一个是测量，一个是找风险。

这带来一个追问：**它们真的需要拆开吗？**

```text
支持拆：目的不同 → prompt 差异大 → 混在一起会互相稀释
反对拆：同一份行情数据要取两次（各取一次，浪费）
       两个 agent 的结论可能矛盾，主 agent 还要调和
```

**如果重划，一个更干净的方案**：

```text
按"数据源"分 → macro / market
market 内部再按"分析步骤"拆 skill，而不是拆 agent
  quant 变成 skill: "先算收益波动，再看技术指标"
  risk  变成 skill:  "在 quant 的结果上算尾部风险和集中度"
```

理由：**risk 的分析天然依赖 quant 的产物**（要算 VaR 得先有收益序列）。拆成两个 agent 意味着 risk 要重新取一遍数据；写成一个 agent 的两个 skill 则可以复用。

##### 另一种可行的划法：按"时间尺度"

```text
短期  日线内，技术面、情绪、事件
中期  几个季度，估值、盈利预期
长期  几年，结构性因素、政策
```

优点：**每个尺度对应不同的数据频率，工具集自然不同。**
缺点：跨尺度的结论冲突难调和。

##### 判据小结

| 划分维度 | 适合情况 | 风险 |
| --- | --- | --- |
| 按数据源 | 源差异大、各自体量大 | 同一源被多个 agent 重复取 |
| 按分析类型 | 目的差异大、prompt 需要隔离 | 工具集重叠时拆分收益低 |
| 按时间尺度 | 数据频率不同 | 跨尺度结论冲突 |
| 按流程阶段 | 有严格先后依赖 | 失去并行 |

**没有唯一正确答案，要能说出"为什么这样分、代价是什么"。**

##### 面试时这样收尾

> "现在的划分是按数据源加分析方法：macro 用宏观序列，quant 和 risk 用行情。前两个理由都成立——上下文隔离和工具隔离。但我注意到 quant 和 risk 的工具集完全一样，区别只在分析角度，而 risk 的分析其实依赖 quant 的产物。所以如果重划，我会把 market 合成一个 agent，quant 和 risk 变成它的两个 skill，这样数据能复用，也避免两个 agent 给出矛盾结论再由主 agent 调和。"

##### 加分点

敢说"现有划分有一处可以更好"并给出理由，比背"高内聚低耦合"有说服力得多。

</details>

---

**题 34 ★★★** 工具结果加载了 evidence store，但历史裁剪只保留指针。如果 store 本身满了（磁盘/配额），会发生什么？该怎么设计？

<details>
<summary>参考答案</summary>

这题考**"二级存储"的故障模式**——很多人只想到主流程，不想底层存储坏了怎么办。

##### 先说会出什么事

```text
store 满了 → publish 失败 → 没有 evidence id
    ↓
结果不能裁（elidable 的条件 ① 是 Boolean(result.evidence)）
    ↓
只能截断文本（有损），或者直接失败
```

所以不会"静默损坏"，而是**退化成更粗暴的裁剪**。这已经比想象中好——因为 `elidable` 那道检查挡住了。

但还有更隐蔽的一条：

```text
指针已经在上下文里（[e1]），但 store 里的 e1 被清理了
    ↓
模型调 evidence("e1") → 取不到
    ↓
模型以为"这个数据丢了"，可能重新调一次原始工具
```

**不会报错，只会让模型多做一次无用功**——和题 30 的"不报错的错误"同一类问题。

##### 怎么设计才稳

**① 指针必须能自证**

指针里带足够的元信息，让"取不到"和"原本就没有"可以区分：

```text
[e1] price_history QQQ 1y (as of 2026-12-07)
```

即使 store 里查不到，模型也知道**这是一次真实发生过的查询**，可以决定重取或如实说明。

**② 分级保留，而不是一刀切**

```text
热    最近 N 次的结果，完整保留
温    近期结果，只留 preview（前几百字符）
冷    早期结果，只留元信息（工具名 + 参数 + 时间）
```

按"被引用过几次"决定热度——**被 evidence 取回过的结果不该被清**。

**③ 容量水位要预警，不能等满了才处理**

```text
80%  → 告警 + 开始淘汰冷数据
95%  → 只保留热数据
100% → 停止 publish，退回纯截断模式
```

关键是**在满之前就开始降级**，而不是满了之后发现 publish 全都失败。

**④ publish 失败要有明确返回**

```typescript
// 好
record = undefined   → 不生成 id → 不可裁 → 走截断
// 坏
record = { id: "e1" } 但 store 里没写进去  ← 指针指向空气
```

**⑤ 会话级别的总配额**

单个 store 无限增长迟早出事。应该按会话设配额：

```text
一个 turn 最多 N MB
一个 session 最多 M MB
超了 → 淘汰最老的、最冷的
```

##### 一个设计上的原则

```text
指针是"承诺"：承诺这个数据我能给你。
如果兑现不了，就不该给指针。
```

所以顺序应该是：

```text
先确认能存 → 再生成 id → 才能裁成指针
存不下     → 不生成 id → 只能截断
```

**宁可损失信息，也不能给出无法兑现的指针。**这和数据库的"先写日志再返回成功"是同一个原则。

##### 面试时这样收尾

> "store 满了不会静默损坏，因为裁剪的前提是有 evidence id——存不下就不生成 id，结果只能走截断这条有损路径，这是对的降级。但有个更隐蔽的问题：指针已经进了上下文，而 store 里的对应数据被清了，模型去取会取不到，而且不报错。所以要分级保留、按水位提前淘汰、被引用过的不要清，并且按会话设总配额。核心原则是：指针是一份承诺，兑现不了就不该给。"

##### 加分点

能说出"**指针是承诺**"这个类比，把存储故障和协议完整性联系起来——这比说"加个告警"高一个层次。

</details>

---

### 18.8 对比方案：不能只知道一种做法

前面几组考"这个项目怎么做"。这一组每道题都给**两到三种主流方案**，考你能不能说出各自的适用场景和取舍。

**面试里最容易被扣分的就是"只知道我们系统这么做"**——面试官一追问"为什么不用 X"，就答不上来。

答这类题的通用结构：

```text
① 有哪几种做法（说得出 2-3 种，说明你真的调研过）
② 各自解决什么问题、代价是什么
③ 你选的方案基于什么约束
④ 什么情况下你会换方案
```

---

**题 35 ★★★** 会话恢复：日志 + 提交点 vs 快照。这两种做法各自的代价是什么？什么时候该换？

<details>
<summary>参考答案</summary>

##### 三种做法摆在桌上

| 做法 | 恢复依据 | 典型代表 | 存储 | 能审计过程吗 |
| --- | --- | --- | --- | --- |
| **日志 + 提交点** | event 全记，commit 划界 | 本仓库、数据库 WAL | O(n) | ✅ 能看原文 |
| **快照** | 每步存一份完整 state | LangGraph Checkpoint、多数 RAG 系统 | O(n²) | ❌ 只有状态点 |
| **混合** | 定期快照 + 后续 commit 重放 | 大型系统常用 | O(n) | ✅ |

##### 日志 + 提交点怎么工作

```text
event    每个动作都记（给展示和审计）
commit   一轮结束时的状态变更（recovery 只认这个）
```

恢复逻辑：

```text
崩溃前没 commit → 那一轮完全丢弃
崩溃前有 commit → 那一轮完整恢复
```

**本质是把"一轮对话"当事务**——commit 就是 commit point，这和数据库 WAL 是同一个思想。

代价：

```text
恢复要重放所有 commit
session 几百轮时，重放会变慢
```

##### 快照怎么工作

```text
step 1 → checkpoint_1（完整 messages 拷贝）
step 2 → checkpoint_2
崩溃 → 加载最近的 checkpoint
```

优点：

```text
恢复是 O(1)：直接加载，不用重放
实现简单：不用区分 event 和 commit，不用管增量
```

缺点：

```text
存储 O(n²)：500 轮的 session 每轮存全量，体积爆炸
没有过程记录：只能看到"第 N 轮结束时的状态"，看不到中间做了什么
```

##### 所以判据是两条

```text
① 需不需要审计过程？
   需要 → 日志（快照给不了"当时调了什么工具、返回什么"）
   不需要 → 快照更简单

② session 有多长？
   短（十几轮） → 两种都行
   长（几百轮） → 日志 O(n) 更省存储，但要加定期快照优化恢复速度
```

##### 本仓库为什么选日志

金融场景要审计：**"谁在什么时候、依据哪些证据、做了什么判断"必须可回溯**。快照只能给最终状态，给不了这个过程。

而且这份日志顺便解决了"崩溃前半截对话怎么展示"——前端可以说"上次到这里中断"，但那段不进历史（不参与模型上下文）。

##### 什么时候我会换方案

```text
如果产品不需要审计 → 换快照，实现简单一个量级
如果 session 平均只有几轮 → 快照，O(n²) 的代价可以忽略
如果恢复延迟是硬指标（比如秒级 SLA）→ 加定期快照做混合
```

##### 面试时这样收尾

> "这两种不是对错，是需求不同。日志 + 提交点能审计过程，存储 O(n)，但恢复要重放；快照恢复 O(1)，实现简单，但存储 O(n²) 且看不到过程。我们选日志是因为金融场景要审计——必须能回答'依据哪些证据做的判断'。如果哪天审计不是硬要求，我会换快照，实现成本低一个量级。"

##### 加分点

能说出"**恢复延迟是硬指标时会做混合：定期快照 + 后续 commit 重放**"，说明你理解这两者不是互斥的。

</details>

---

**题 36 ★★★** 上下文压缩：摘要 vs 滑动窗口直接丢 vs 检索式。三种方案怎么选？

<details>
<summary>参考答案</summary>

##### 三种做法

| 方案 | 做法 | 信息保留 |
| --- | --- | --- |
| **摘要** | 老对话让模型写成纪要 | 语义保留，细节丢 |
| **滑动窗口** | 直接丢掉最旧的 N 轮 | 全丢，无保留 |
| **检索式** | 原文存外部，按需搜回来 | 完整保留，按需取 |

本仓库是**摘要 + 指针**的混合：轮内换指针（可回取），跨轮写纪要（语义保留）。

##### 滑动窗口：最便宜，但会丢关键信息

```typescript
// LangChain 的 trimMessages 就是这个思路
trimMessages(messages, { strategy: "last", maxTokens: 45, startOn: "human", endOn: "tool" })
```

优点：

```text
零成本（不调模型）
可预测（丢掉哪几条是确定的）
```

致命缺点：

```text
可能丢掉"最初的任务目标"
```

这是真实坑：跑 40 轮之后，第 1 轮说的"我要一份可以给客户看的报告，不要内部术语"被丢了，后面全跑偏。

**所以滑动窗口一定要保护头部**——system prompt 和第一条 user 消息必须保留。

##### 摘要：保语义，但有损且有成本

优点：

```text
能保留"做过什么、结论是什么"
token 压缩比高（10:1 到 20:1）
```

缺点：

```text
有损：细节丢失（"20 日线 659.17"变成"查过均线"）
有成本：要调一次模型
有失败可能：摘要本身可能被截断或为空，需要校验
```

**所以摘要失败时应该原样保留历史**，不能"摘要失败就当没有历史"。

##### 检索式：最完整，但最重

```text
原文存向量库 / 文件
需要时按语义或关键词搜回来
```

优点：

```text
信息零丢失
上下文可以很小（只放搜回来的几条）
```

缺点：

```text
要有检索基础设施
检索可能召回错的（语义相似但时间不对）
模型不知道自己"该搜什么"——不知道的往往想不到去搜
```

最后一条最要命：**模型不知道自己缺什么，就不会主动去检索。**

##### 怎么选：看三个问题

```text
① 老信息还会不会被用到？
   经常用 → 摘要（保证大体在脑子里）
   偶尔用 → 检索（按需取）
   几乎不用 → 滑动窗口（直接丢）

② 细节精度重要吗？
   重要（数值、代码、合同条款）→ 检索（原文保留）
   不重要（只说"做过什么"）→ 摘要

③ 能容忍额外延迟吗？
   能 → 摘要/检索
   不能 → 滑动窗口
```

##### 本仓库为什么这么做

```text
轮内（同一任务继续）  → 换指针：细节还可能要用，且能低成本回取
跨轮（新问题）        → 写纪要：老细节基本用不上了，但要知道"做过什么"
```

**这正是"精度+成本"的分层**：越近的信息越该精确，越远的信息越该抽象。

##### 一个常见误区

```text
以为"摘要比丢好" → 所以所有情况都摘要
```

不对。如果 session 只有 3 轮且每轮很大（比如读了一个 100K 的文档），摘要反而会**丢掉文档里最需要的细节**。这种情况该用检索——把文档存起来，按问题取相关段落。

##### 面试时这样收尾

> "三种方案的取舍在于'老信息还会不会被用到'和'细节精度要求'。滑动窗口最便宜但会丢最初的任务目标，所以一定要保护头部；摘要能保留语义但有损且要花一次模型调用；检索信息零丢失但依赖模型知道自己该搜什么——这是它最大的问题。我们的做法是分层：轮内换指针保留精度，跨轮写纪要保留语义。如果任务变成'反复查阅一份长文档'，我会换成检索而不是摘要。"

##### 加分点

能指出"**模型不知道自己缺什么，所以不会主动检索**"这个检索式的根本局限，说明你想过它的失效场景。

</details>

---

**题 37 ★★★** 工具并发：串行 vs 全并发 vs 分组并发。为什么中间那个往往是最优？

<details>
<summary>参考答案</summary>

##### 三种做法

| 做法 | 延迟 | 正确性 | 实现 |
| --- | --- | --- | --- |
| 串行 | 求和 | 一定对 | 最简单 |
| 全并发 | 取最慢 | **可能错** | 简单 |
| 分组并发 | 接近取最慢 | 对 | 中等 |

本仓库是第三种。

##### 串行：正确但慢

```text
查行情 3s + 查宏观 4s + 查情绪 2s = 9s
```

在 agent 场景里代价很大：**一个任务十几步，每步都要等几秒，总时长迅速膨胀。**

##### 全并发：快但可能错

```text
max(3s, 4s, 2s) = 4s
```

问题在于**有副作用的工具不能并发**：

```text
write_a 和 read_b 同时跑
read_b 看到的是 write_a 执行前还是执行后的状态？  ← 取决于调度
→ 结果不可复现，同样输入跑两次不同答案
```

这在金融场景特别致命：**"先下单再查持仓"和"先查持仓再下单"结论完全不同。**

##### 分组并发：把"连续且安全"的攒成一批

```typescript
// [read_a, write_b, read_c, read_d]
//        ↓
// [read_a]  [write_b]  [read_c, read_d]
```

规则：

```text
连续且 parallelSafe → 攒批并发
遇到不安全的      → 前面的批先跑完，单独执行它，后面重新攒
```

为什么这样最优：

```text
① 大部分实际场景里，模型倾向于连续调几个"取数"工具
   → 这几批能吃满并发收益
② 有副作用的调用本来就是少数
   → 让它们单独占一段，延迟损失很小
```

##### 三种做法之外的第四种：依赖图

理论上可以做到更优——**按依赖关系调度**，而不是按顺序分组：

```text
read_a 和 read_c 没有依赖 → 可以一起跑
write_b 依赖 read_a       → 等 read_a
read_d 依赖 write_b       → 等 write_b
```

但代价是：**必须显式声明依赖关系**，而模型不会主动声明。

现在的 `parallelSafe` 是个粗粒度近似：**它不追求最优调度，只追求"不踩到"**。

##### 判据

```text
工具集里有副作用工具吗？
  没有 → 全并发（最优）
  有   → 分组并发（本仓库）
  有且依赖复杂 → 串行，或者引入显式依赖声明
```

##### 什么时候该退到串行

```text
工具之间有隐式依赖，而声明不出来（比如都读写同一个外部系统）
调试期间（并发让问题难复现）
```

**"退到串行"不是退步，是承认"正确性优先于性能"。**

##### 面试时这样收尾

> "三种做法里串行最保险但慢，全并发最快但可能踩到副作用工具——金融场景里'先下单还是先查持仓'结论完全不同，踩了是数据错误。我们选分组并发：连续且标注了 parallelSafe 的攒成一批并发，遇到有副作用的切开。这个方案能吃掉大部分收益，因为实际调用里多数是连续取数。更强的做法是按依赖图调度，但要求模型显式声明依赖，成本不划算。如果工具间有声明不出来的隐式依赖，我会直接退到串行。"

##### 加分点

能提出"**有第四种做法：按依赖图调度，但要求显式声明依赖**"，并说明当前方案是个粗粒度近似——这体现你知道设计空间的边界在哪。

</details>

---

**题 38 ★★★** 工具错误回报：结构化错误码 vs 自然语言错误。两者能取长补短吗？

<details>
<summary>参考答案</summary>

##### 两种做法

| 做法 | 例 | 模型能做什么 |
| --- | --- | --- |
| **错误码** | `{"error": "invalid_arguments", "field": "amount"}` | 知道类型，但不知道具体怎么改 |
| **自然语言** | `"参数 amount 应为整数，你传了'一百'"` | 知道怎么改，但机器不好统计 |
| **两者结合** | 码用于程序判断，文本用于模型行动 | 都要 |

本仓库是**第三种**：`CallFailure` 状态码给 transcript 和统计用，`output` 文本给模型读。

##### 为什么单一错误码不够

```text
invalid_arguments
    ↓
模型知道"参数错了"，但不知道哪个参数、错在哪
    ↓
只能把整个参数重写一遍，可能引入新错误
```

实测过：`calc` 只报 `unexpected "{"` 时，模型要试两轮才改对；补上 `Write it as {"expression": "...", "values": {...}}` 后一轮就改对。

**信息量差一句，成本差两倍。**

##### 为什么单一自然语言也不够

```text
"参数好像有点问题，请检查一下"
```

三个问题：

```text
① 没法程序化统计（多少比例是参数错？）
② 没法做策略（不同类别不同处置）
③ 不稳定：同一个错误每次措辞可能不同
```

##### 结合的正确做法

关键在于**两者服务不同读者**：

```text
错误码  → 程序读：进 transcript、做统计、驱动 recover 分支
错误文本 → 模型读：带着"下一步怎么做"
```

代码上的体现：

```typescript
type CallFailure =
  | "unknown_tool"          // 程序据此决定：不重试，换工具
  | "invalid_arguments"     // 程序据此决定：重试一次
  | "cancelled"
  | "refused"
  | "failed"
  | `data_${DataKind}`;     // 程序据此决定：换源 / 如实报告
```

而模型读的是 `output` 那段文本。

##### 一个更进一步的实践：把"怎么改"直接写进错误

你实际改过的那个 `HINT`：

```typescript
const HINT =
  '. Write it as {"expression": "(a - b) / b * 100", "values": {"a": 644.16, "b": 759.66}} — ...';

if ("error" in result) throw new ToolRefusalError(`calc: ${result.error}${HINT}`);
```

**这是"错误即文档"的思路**——模型不会去查文档，报错就是它唯一能看到的说明书。

##### 判据

```text
要不要分码？  需要程序区分处置 → 要
要不要给文本？需要模型自纠     → 要
两者冲突吗？  不冲突，一个是 type 一个是 output
```

##### 一个容易漏的边界：错误文本要脱敏

```text
给模型看：  数据库报错 "column users.email not found"（详细）
给用户看：  "查询失败了"（脱敏）
给日志看：  完整堆栈
```

**同一个错误的三种呈现，读者不同。**

##### 面试时这样收尾

> "这两者不冲突，服务的是不同读者。错误码给程序用——进 transcript、做统计、驱动 recover 分支；错误文本给模型用——必须带'下一步怎么做'。我们分六类码，但每类都配一句可执行的提示，比如参数错就直接给出正确格式，模型下一轮照抄。实测补一句格式能省两轮。另外要注意文本要做脱敏分层，给模型看详细，给用户看简化。"

##### 加分点

能提到"**同一错误三种呈现**（模型/用户/日志）"这件事，说明你意识到错误信息的受众不只是模型。

</details>

---

**题 39 ★★★** 多 agent 通信：星型（supervisor）vs 共享黑板 vs 消息总线。第三种在 agent 场景里为什么少见？

<details>
<summary>参考答案</summary>

##### 三种做法

| 做法 | 结构 | 谁看得到谁 |
| --- | --- | --- |
| **星型 supervisor** | 中心调度 | 子 agent 互不可见，只与中心通信 |
| **共享黑板** | 公共区读写 | 都能读写同一个区 |
| **消息总线** | 发布订阅 | 按 topic 收，拓扑灵活 |

本仓库是第一种。

##### 星型：上下文隔离最强，但中心是瓶颈

```text
主 agent ──派活──→ A ──报告──→ 主 agent
         ──派活──→ B ──报告──→ 主 agent
```

优点：

```text
上下文隔离彻底（A 完全看不到 B）
成本可预测（N 个子任务，各自有步数上限）
错误不传染
```

缺点：

```text
中心 agent 承载所有结论的调和，上下文压力大
信息传递要经过中心，可能丢失细节（压成 report）
```

##### 共享黑板：信息共享好，但会串味

```text
A 写黑板 → B 读黑板 → B 也写黑板 → C 读到 A+B
```

优点：

```text
信息可以累积，不用重复取数
```

缺点：

```text
① 谁写什么格式？没有统一契约就互相污染
② 读到的是"别人加工过的"，原始证据丢了
③ 并发写需要锁，否则互相覆盖
```

**第 ② 条在金融场景特别危险**：A 写的"20 日线 659"如果算错了，B 读去当输入，错误就传递下去了。而且 B 不知道这是 A 算的，还是原始数据。这正好对应前面说的“错误被互相背书”。

##### 消息总线：灵活，但 agent 场景缺一个关键东西

```text
A 发布 "行情就绪" → 订阅者收到 → 处理 → 发布
```

优点：

```text
解耦，拓扑可动态调整
天然支持并行和异步
```

**为什么 agent 场景少见**：

```text
① 没有"确定谁该收" —— topic 是人和程序设计的，
   但 agent 面对的是开放问题，事先不知道需要哪些 topic
② 没法预算控制 —— 发布订阅是广播式的，一次操作可能触发 N 个消费者，
   而 agent 的预算是按"步数×token"算的，总线式触发很难封顶
③ 终止条件难定义 —— 星型是"所有子 agent 返回"，总线上是"没消息了"，
   而 agent 之间的消息可能永远不结束（互相反问）
④ 调试困难 —— 消息乱序交织，复现要连顺序一起复现
```

##### 所以判据不是"哪个更先进"，是"任务形状"

```text
任务可枚举、需隔离  → 星型
任务需信息累积      → 黑板（但要加写权限和格式契约）
任务需事件驱动      → 总线（但要先解决终止和预算）
```

##### 那什么场景总线真的合适

```text
长驻服务型 agent（比如监控、告警），而不是"回答一个问题"
因为这类场景事件源是明确的、topic 事先能设计、也不要求几分钟内结束
```

**"回答一个问题"和"长驻监听"是两种完全不同的 agent，拓扑选择也该不同。**

##### 面试时这样收尾

> "三条路各有适用形状。星型适合'任务可枚举、需要上下文隔离'，代价是中心承载所有调和。黑板适合'信息需要累积'，但必须加写权限和格式契约，否则一个 agent 算错的数据会被别人当输入，错误就传下去了。消息总线在 agent 场景少见，因为它和 agent 的两个硬约束冲突：一是预算要能封顶，总线式广播触发很难预估成本；二是要有明确终止条件，而 agent 之间可能互相反问停不下来。总线更适合长驻监听型 agent，不是回答问题型。"

##### 加分点

能指出"**消息总线和 agent 的预算/终止约束天然冲突**"，而不是笼统说"总线太复杂"——这是从约束出发思考，而非从复杂度出发。

</details>

---

**题 40 ★★★** 模型选择：单模型统一 vs 按 agent 分工选模型 vs 按任务阶段选模型。各有什么坑？

<details>
<summary>参考答案</summary>

##### 三种做法

| 做法 | 例 | 优点 | 坑 |
| --- | --- | --- | --- |
| 单模型统一 | 全用同一个模型 | 简单、行为一致 | 成本或能力浪费 |
| 按 agent 分工 | macro 用便宜的，main 用强的 | 成本优化 | 质量不可控、难调试 |
| 按阶段选 | 采集用小模型，总结用大模型 | 成本最省 | 一致性差、切换开销 |

##### 按 agent 分工：听起来合理，但有一个硬问题

```text
cost 视角：macro 只做数据整理 → 用便宜模型
          主 agent 要做调和判断 → 用强模型
```

坑在于**质量瓶颈在弱的那一环**：

```text
macro 用弱模型 → 漏掉关键读数、把 VIX 和恐惧贪婪搞混
              → 主 agent 再强也救不回来
```

而且这类问题**很难发现**：报告看起来完整，只是数字偏了或口径错了。

**判据**：这个 agent 的输出是"原料"还是"结论"？

```text
原料（原始数据整理）  → 可以用弱模型，因为可校验（数字对不对一眼看得出）
结论（判断、归因）    → 必须用强模型，错了很难发现
```

##### 按阶段选：最省，但一致性差

```text
采集阶段  小模型（只按 schema 填数）
分析阶段  大模型
总结阶段  大模型
```

坑：

```text
① 同一份任务里两套模型的"理解"不同，交接处容易丢信息
② prompt 要为两个模型分别调优（不同模型的指令遵循能力差很多）
③ 出错时不好定位是哪一段的问题
```

**所以按阶段选的前提是：阶段之间是"结构化交接"（JSON 进、JSON 出），不是"自然语言交接"。**

##### 单模型统一：最稳，但浪费

```text
优点：行为一致、prompt 只调一套、调试路径单一
缺点：简单任务用强模型是浪费
```

**在什么情况下"浪费"是可以接受的**：

```text
任务量不大       → 省钱意义不大
质量要求高       → 稳定优先
团队小           → 维护两套 prompt 成本高于省下的钱
```

本仓库作为个人项目，`specs/agents/*.md` 里的 `model` 字段目前还只是预留（写了会有 notice 但不生效）——**这也是"先不优化"的合理选择**。

##### 一个常被忽略的成本：切换模型会丢缓存

```text
同一模型连续调用 → provider 的 prompt cache 命中率高（省 input 费用）
换模型           → cache 全部失效
```

所以在多 agent 场景里，"按 agent 分模型"可能**省下的 token 费用被缓存失效吃掉**。

这条很反直觉，但确实存在。

##### 判据汇总

```text
输出可校验吗？   可 → 可以用弱模型
交接是结构化吗？ 是 → 可以按阶段切模型
任务量够大吗？   不够 → 别优化，统一模型
缓存很重要吗？   重要 → 别频繁切模型
```

##### 面试时这样收尾

> "三种都要看具体约束。按 agent 分工的坑是质量瓶颈在最弱那环——原料环节用弱模型可以，因为数字对不对能校验；但结论环节用弱模型，错了很难发现。按阶段切模型要求阶段之间是结构化交接，否则两套模型的'理解'不一致，交接处会丢信息。还有一个反直觉的点：频繁切模型会让 provider 的 prompt cache 失效，省下的 token 费用可能被吃掉。任务量不大时，统一模型反而更划算。"

##### 加分点

能提"**切换模型会丢 prompt cache**"，这是实际做过才有的认知；再补"任务量不大就别优化"，体现成本意识是分场景的，不是无条件省钱。

</details>

---

### 18.9 用这张表自评

答完后按档位统计，判断掌握程度：

| 答对情况 | 说明 | 下一步 |
| --- | --- | --- |
| ★ 全会，★★ 过半 | 骨架清楚了 | 挑 ★★★ 里没答上的回章重读 |
| ★★ 全会，★★★ 过半 | 懂了机制 | 可以直接看 `loop.ts` 源码验证 |
| ★★ 有 3 题以上答偏 | 只背了结论 | 回第七、八章，重点看"为什么" |
| ★ 就有答不上 | 章节没读进去 | 按第十五章的读法重新过一遍 |
| ★★★ 全部答得出 | 可以拿去面试 | 试着不看文档讲给一个人听 |

最有效的自测方式不是做题，而是**找一道 ★★★ 题，不看答案，用白板讲三分钟**。讲不下去的地方就是没懂的地方。
