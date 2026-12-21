# 四个经典 Agent 架构解读：OpenClaw · Hermes · OpenHands · LangGraph

> 第一章先立骨架（一个 while 循环、五个部位、每个部位要问的问题）；第二章用同一条推理链（定位 → 任务 → 功能要求 + 硬约束 → 设计 → 代价）对四个样本各走一遍：OpenClaw（常驻个人助手）、Hermes（会自己变强的个人助手）、OpenHands（事件溯源的编码 Agent）、LangGraph（有状态图编排）。第三～五章把三家机制和取舍讲清；第六章横向对照；第七～十二章是架构师面的深水区：失效边界、企业横切、规模翻十倍、开放设计题、自测、够用判据；第十三章补六个框架之下的工程难点：模型调用层、工具失败语义、评测与可观测，另三个压成一张表。
>
> 事实口径：OpenClaw / OpenHands / LangGraph 均按 2026-12 官方文档；标「推演」「判断」的段落是架构推理，不是官方实现承诺。

## 一、先立骨架：一个循环、五个部位、每段几问

读任何 Agent 的架构之前，先把所有 Agent 共用的底子立住：**主体是一个 while 循环；循环伸出去五个接口（部位）；每个部位再配几个必答的问题（尺子）。** 这一章只做这一件事——看完它就带着一套词汇，后面读哪一家都在这一副骨架上对位置。

### 1.1 一个 while 循环就是 Agent 的全部

```python
state = {"messages": [user_msg]}               # 状态：显式结构，不藏在 prompt 里

for step in range(max_steps):                  # 硬上限：防死循环的最后一道闸
    ctx = build_context(state, token_budget)   # 上下文：裁剪 / 压缩 / 注入记忆
    resp = llm(ctx, tools=tool_schemas)        # 调模型
    if not resp.tool_calls:                    # 纯文本、没有工具调用 → 本轮结束
        return resp.text
    for call in resp.tool_calls:               # 模型要调工具
        if not allowed(call):                  # 权限 / 沙箱 / 审批
            state.append(rejected(call))
            continue
        state.append(execute(call))            # 执行并把观察回填，进入下一轮
```

逐行看四个接口：

- 第 1 行：**状态**是一个显式对象。复杂度从「塞进 prompt」搬到「数据结构」，后面才能裁剪、压缩、恢复。
- 第 3 行：**硬上限**。模型再聪明也可能绕圈，兜底只能靠代码里的 `max_steps` 一类数字。
- 第 4 行：**上下文构造**。裁剪、压缩、记忆注入、技能索引，全发生在调模型之前。
- 第 8–12 行：**边界**。工具不是调了就执行，中间要过权限、沙箱、审批；被拒也要作为观察回填。

循环本身一百行就够，生产系统的大部分代码都花在补这四个接口上。后面三家的差别，就是它们把哪几个接口做厚了。

**面试视角：真让你手写一个最小循环，评分点在哪**

面试官看的是**循环的每一行在真实环境里会怎么坏**，并不看 `while` 写得对不对。新手版通常是：

```python
while True:
    resp = llm(messages, tools)
    if not resp.tool_calls: break
    for c in resp.tool_calls: messages.append(execute(c))
```

这段能跑 demo，但被问「模型一直调工具怎么办」「工具报错呢」「同时调两个工具呢」就露馅。及格版是在它上面补四样东西：

```python
messages = [{"role": "user", "content": user_input}]
for step in range(MAX_STEPS):                       # ① 硬上限
    ctx = trim_to_budget(messages, BUDGET)          # ② 每轮重新装上下文
    resp = llm(ctx, tools=tool_schemas)             #    模型调用可重试 / 降级
    messages.append(resp.message)                   # ③ 先回填 assistant 消息（终结也写进历史）
    if not resp.tool_calls:                         # ④ 自然终止
        return resp.text
    for call in resp.tool_calls:                    # ⑤ 并行调用必须逐个回填
        try:
            args = json.loads(call.arguments)       # ⑥ 参数坏了是观察，不是异常
            out = run_tool(call.name, args)         #    工具层做权限 / 沙箱
            content = truncate(out)                 #    大结果截断或外置指针
        except Exception as e:
            content = f"ERROR: {type(e).__name__}: {e}"
        messages.append({"role": "tool", "tool_call_id": call.id, "content": content})
raise MaxStepsExceeded(step)                        # 超上限显式失败，不静默
```

注意 ③④ 的顺序：**先把 assistant 消息写进 state，再判断是否终止**。这样终止分支留下的历史也是完整的（最后一条是助手回复），落盘或下一轮不会丢；而且「写状态」只有一条路径。顺序反过来也能跑，但终止那次回复就不在 messages 里了。协议上唯一硬要求是：assistant 的 `tool_calls` 消息必须排在对应 `tool` 结果之前。

| 档    | 评分点                                                                                                 | 面试官怎么问出来        |
| ---- | --------------------------------------------------------------------------------------------------- | --------------- |
| 必答   | **终止双保险**：模型无 `tool_calls` 是正常停；`MAX_STEPS` 是代码兜底——不能把「该不该继续」全交给模型                                  | 「模型死循环怎么办」      |
| 必答   | **回填要成对**：assistant 的 `tool_calls` 消息必须先追加，每个 call 对应一条 `tool` 消息且带 `tool_call_id`（少一条下一轮 API 直接报错） | 「多个工具结果怎么放回上下文」 |
| 必答   | **出错是观察不是崩溃**：JSON 解析失败、schema 不对、超时、抛异常，统一转成错误文本回给模型，让它重试或换路                                       | 「工具挂了怎么办」       |
| 必答   | **状态是显式列表**：messages 是数据结构，不是拼 prompt 字符串；每轮只传模型该看的，不是把历史永远全塞                                       | 「上下文爆了怎么办」      |
| 加分   | 大结果截断 / 外置 + 指针；token 计数与预算；每步 trace；权限 / 审批在工具层；工具结果当不可信输入                                         | —               |
| 直接扣分 | `while True` 无上限；只回填结果不回填 assistant 调用；丢 `tool_call_id`；工具异常直接 raise；控制流写进 system prompt；没有任何日志     | —               |

**六个追问，提前备好**：

1. **一次调了两个工具，一个失败一个成功？** → 两条都回（按 `tool_call_id` 对应，不能只回失败那条）：协议上 assistant 的每个 `tool_use` 都必须在紧接着的 `tool_result` 里得到应答，少一条 API 直接报错；语义上成功那条也要回，否则模型不知道它成了、下一轮可能重复调它，非幂等动作（发消息、扣款）会做两次。回完之后模型看到「一个成、一个败」，它自己决定只重试失败的那个——**「只重试一个」是模型的决策，「两条都回」是协议与正确性的要求，不是一回事**。失败那条写错误文本（Anthropic 是 `tool_result` 带 `is_error: true`）。
2. **工具输出 5MB 怎么办？** → **截断由代码在回填前做**（`truncate(out)` / 工具层），模型从头到尾没看到那 5MB：保留头尾各 N 字符，全文落盘/库，回填给「存在哪 + 共多少行 + 怎么查」的指针 + 摘要；或让工具支持分页/过滤。5MB 约上百万 token，直接进上下文会超窗或烧钱，所以这一步只能是确定性代码，不是模型自觉少看。
3. **怎么防死循环烧钱？** → `MAX_STEPS` + 单次 token 预算 + 步内超时 + 重复调用检测（同工具同参数连续 N 次）。
4. **怎么测这个循环？** → 脚本化假模型（按序列返回固定 tool_calls / 文本）注入，断言：上限会触发、错误被回填、消息成对完整。
5. **流式参数怎么拼？** → 流式响应里，工具调用的参数不是一次给全，而是**被切成若干片、随 SSE 分片一段段到达**；每个分片带着 `index` 说明它属于第几个工具调用。做法是按 `index` 攒：`id` / `name` 首次出现时记下，`arguments` 字符串逐片拼接；直到收到 `finish_reason=tool_calls`（Anthropic 是 `content_block_stop`）才算拼完，这时才 `json.loads` 并执行。中途任何一片都是残缺 JSON（如 `{"ci`），提前解析必然失败；多个并行调用同时流回时不分 `index` 会把参数拼串。

```python
calls = {}                                    # index -> {id, name, args}
async for chunk in llm_stream(ctx, tools=tool_schemas):
    for d in chunk.tool_call_deltas:          # 每个分片带 index
        c = calls.setdefault(d.index, {"id": None, "name": "", "args": ""})
        if d.id:    c["id"] = d.id
        if d.name:  c["name"] += d.name       # 名字也可能分片
        if d.arguments: c["args"] += d.arguments
    if chunk.finish_reason: break             # tool_calls → 全部拼完
for c in calls.values():
    args = json.loads(c["args"])              # 拼完才解析、才执行
```

1. **为什么不把「最多调 5 次工具」写进 prompt？** → 模型可能不遵守；硬上限必须是代码里的数字。

一句话：**面试要的最小循环 = 状态、上限、上下文、错误回填，两两不缺**；能主动说出「什么情况会坏、我在哪兜底」，就比只写出 demo 的人高一档。

### 1.2 骨架的五个部位：循环伸出去的五个接口

1.1 的代码是一个「单步视角」：四个接口都在一步之内。把视野拉到整个会话与流程，循环实际伸出去的是**五个接口（五个部位）**——生产系统的代码全堆在这五段上：

| 段       | 里面装什么（读源码时找这些模块）         |
| ------- | ------------------------ |
| ① 入口与会话 | 渠道适配、路由、会话分桶、队列          |
| ② 执行循环  | step 怎么切、流式、并行工具调用、上下文装配 |
| ③ 状态与记忆 | 日志 / 快照 / 文件 / 压缩 / 检索   |
| ④ 工具与权限 | 契约、注册表、沙箱、审批、风险分级        |
| ⑤ 编排与恢复 | 图、检查点、中断、委派              |

每一段具体要问哪几个问题，下一节按 ①～⑤ 逐一给出。

![同一副 Agent 骨架，三个项目各自加厚了一段](harness-skeleton-three-cuts.svg)

读图三句：彩色格 = 这家把这段做厚了；浅灰 = 有但不深；灰虚线 = 基本不管。**加厚必有代价**——一段做厚，别的段就薄。（此图只画了后文三章详拆的三家；Hermes 的加厚在 2.3 单独说。）

**② 执行循环和 ⑤ 编排，不是一回事吗？** 容易混，因为单 Agent 单循环时它们确实合一。分开看是因为它们管的是两个范围：

| 对比   | ② 执行循环                                                                 | ⑤ 编排与恢复                                                               |
| ---- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 管的范围 | **一条执行线内部**：从收到任务到交出结果，这条线怎么一步步转                                       | **执行线之间 / 节点之间**：多条线、多个步骤、多个角色怎么排                                     |
| 原子   | 一次「调模型 + 执行工具 + 回填」                                                    | 一个节点 / 一次委派 / 一个子 Agent / 一个暂停点                                       |
| 典型问题 | 每轮上下文装什么、怎么裁；step 何时停、有没有硬上限；工具能不能并行；错误怎么回填                            | 分支走哪条、并行结果怎么合、超步何时落盘、interrupt 重跑、幂等、多 Agent 交接                       |
| 谁实现  | Agent runtime / harness 本身（OpenClaw 的 agent loop、OpenHands 的 `step()`） | 编排层：图（LangGraph）、委派（OpenHands 的 TaskToolSet、OpenClaw 的子 Agent / 专家车道） |

- **它是同一个东西的两种形态，不是两个都得有的器官**：Mini-SWE-Agent、TradingAgents 这类单线单循环的项目，编排就退化成了那个 while——所以骨架图里 ⑤ 对应用型项目常是「薄 / 基本不管」。
- **为什么要分开看**：因为「加厚」发生在哪一层，决定了这家在卖什么。OpenClaw / OpenHands 把 ② 做厚（step 切分、流式、并行工具、确认态），编排靠委派和队列；LangGraph 把 ⑤ 做厚（图、超步、条件边、interrupt），节点里的循环它不管——甚至「循环」本身在图里就是一条回跳的条件边。混成一格，就看不出 LangGraph 到底加厚在哪。
- **合成一个会怎样**：分支、并行汇合、人工暂停、断点续跑全写进 while，每加一种流程就多一层 if；跨任务、跨角色的恢复也做不了。所以流程一复杂，编排会被**抽出去变成数据**（图 / 状态机）——这就是 ⑤ 独立存在的原因。

一句话：**② 回答「这一个活怎么一步步做完」，⑤ 回答「多个步骤 / 角色 / 任务怎么排、停了怎么接上」**；③ 是两者共用的账本，④ 是两者都要过的闸。

**⑤ 为什么叫「编排与恢复」，这两件事是一回事吗？** 不是。编排回答「流程怎么走」，恢复回答「走了一半断了怎么办」；把它们并成一格，是因为它们共用同一条边界：

|         | 编排                         | 恢复                                                    |
| ------- | -------------------------- | ----------------------------------------------------- |
| 问题      | 下一步谁跑、分支走哪、并行怎么汇、人插在哪、委派给谁 | 进度存在哪、崩了从哪起、等人回来怎么接、重跑会不会重复副作用                        |
| 粒度靠什么定义 | 节点 / 边 / 超步                | **同一个**节点 / 超步边界（编排切出边界，恢复把边界当存档点）                    |
| 没有对方会怎样 | 没有恢复的编排：一个脚本式流程也能跑，只是断了从头来 | 没有编排的恢复：只剩 ③ 的日志/快照（OpenHands 就是「单循环 + 每步落盘」，没有图也能恢复） |

- **为什么放同一格**：在 LangGraph 这类系统里，两者是同一套执行模型的产物——Pregel 超步既是并行调度的同步点，也是 checkpoint 的落盘点；`interrupt` 既是编排原语（流程暂停），也离不开恢复（`Command(resume)` 从 checkpoint 继续）。**编排定义「在哪断」，恢复定义「从哪起」。**
- **什么时候可以分开看**：OpenHands 没有图，恢复靠每条事件追加（③ 的账本）；LangGraph 有图，恢复靠超步 checkpoint。读一家时，先看它有没有真正的「编排」（图 / 委派），再把恢复归到对应的落盘单位上——单循环的恢复单位是 step，图编排的恢复单位是超步。

**① 入口与会话，也算一个部位？—— 对话「分开」不是白送的**

在「一个进程只跑一次对话」的程序里，会话天然分开，请求对象就是边界——所以 ① 肉眼看是空的。可一旦系统是**常驻的、多入口的、同时跑很多对话的**，「对话分开」就从默认事实变成了一件要专门去实现的事。这段要回答四个问题：

| 问题                  | 具体是什么                                             | 不回答会怎样                                 |
| ------------------- | ------------------------------------------------- | -------------------------------------- |
| 这条消息属于哪个会话？         | 会话键由什么拼（渠道 + 人 / 群 + agent / 租户）；跨渠道的同一个人算不算同一个会话 | 所有人收进一个全局会话，上下文互相污染；或各渠道各存各的，换平台就失忆    |
| 分开的会话里，哪些能同时跑？      | 同键串行、跨键并行（OpenClaw 的 lane / queue）                | 全并行 → 同一会话两条消息交错写历史；全串行 → 一个人的长任务卡住所有人 |
| 历史 / 状态从哪读、写哪、何时重置？ | JSONL 还是会话日志；`/new`、每日切会话清掉什么、保留什么                | 重置会清掉记忆，或长历史挤爆上下文                      |
| 谁能访问这个会话？           | 鉴权、配对、群聊成员（企业里是 tenant_id 进同一把键）                  | 隐私越界、审计对不上人                            |

换个说法：**「每个对话分开」是结果；「用什么当键、谁判定归属、能不能并发、存在哪、谁有权限」才是实现。** 三家各自把同一件事露成了 `sessionKey`（OpenClaw）、`Conversation`（OpenHands）、`thread_id`（LangGraph）——名字不同、问题相同。单进程脚本式的小 Agent（Mini-SWE-Agent）才真的可以没有这一段。

**一句话校准**：「隔离」理解对了；「不同渠道的消息同步一起」要拆开说——不是**同步**（同一会话内部是串行，不是并行跑），而是**映射**：把不同渠道来的消息算到同一个会话键上，于是共用同一段历史。这件事完全由「键怎么拼」决定，两种做法各有代价：

| 会话键怎么拼                                                 | 表现                             | 代价                                     |
| ------------------------------------------------------ | ------------------------------ | -------------------------------------- |
| 键里**含渠道**（agent + channel + peer，如 `...:telegram:123`） | 各渠道各一段会话；换到另一个平台要重新交代上下文       | 语境干净；权限和信任级别能按渠道分级（私聊 ≠ 群聊）            |
| 键**绑用户 ID**、不含渠道（Hermes 就是这么做的）                        | 同一个人在 Telegram 说一半、切到终端/邮件能接着聊 | 不同平台的语境混在一起；群聊和私聊必须分成两个键，否则隐私和注入风险直接串门 |

所以准确的句子是：**会话 = 一把键；同一把键的消息进同一段历史、串行处理；不同键互相隔离、可并行。渠道进不进键，是产品选择，不是默认事实。**


### 1.3 每个部位要问的问题：把尺子挂到部位上

1.2 的五个部位是「量什么」；这一节给每个部位配「怎么量」。读第三～五章的源码，就按这张表逐段问下去：

| 部位      | 要问的问题（从上往下问）                                                        | 回答它决定什么                |
| ------- | ------------------------------------------------------------------- | ---------------------- |
| ① 入口与会话 | 消息从哪进来？同一会话谁串行谁并行？会话与记忆是一份还是两份？                                     | 并发会不会写乱；跨渠道是否延续；重置会丢什么 |
| ② 执行循环  | 一步怎么切？**每一轮模型到底看到什么、怎么裁**？循环有没有硬上限（步数 / token / 超时）？                | 正确性、成本、防死循环            |
| ③ 状态与记忆 | 状态放哪（内存 / 文件 / 日志 / 图）？何时落盘，崩了从哪重来？记忆放哪、什么时候写、怎么检索？                 | 可恢复、可审计、跨会话记得住         |
| ④ 工具与权限 | 工具怎么定义、参数谁校验？动作怎么被约束（策略 / 沙箱 / 审批 / 风险分级）？人在哪介入——**确认是一个状态还是一个弹窗**？ | 安全边界与 HITL 质量          |
| ⑤ 编排与恢复 | 多步 / 多角色怎么排（图 / 委派 / 流水线）？并行结果怎么合并？崩了从哪续、失控怎么强制停？                   | 流程可控性与复杂度              |

之前单独列过的那五把尺子（状态在哪 / 控制流怎么表示 / 何时落盘 / 人在哪介入 / 怎么强制停），其实不是另一套分类，而是**横切每个部位的问题**，现在归位到它们所属的部位：

- 状态在哪、何时落盘 → ③
- 控制流怎么表示 → ②（一步之内）和 ⑤（跨步流程）
- 人在哪介入 → ④，它和 ② 的交界（确认态）正是 OpenHands 那章的看点（4.6 节）
- 怎么强制停 → ②（max_turns）、④（权限拒绝）、⑤（recursion_limit）

第三～五章每读一家，就按 ①～⑤ 逐段填这张表；第六章再按同一张表把三家横向摆开。

**这套问题对谁通用？** 作为「必须被回答的问题」，凡是会自主决策、会调工具的 Agent 都绕不开——但答案可以退化。三种常见退化：

| Agent 形态           | 五段量出来是什么样                                       |
| ------------------ | ----------------------------------------------- |
| 无工具、单轮问答           | ① 无会话；② 一条直线，`max_tokens` 就是上限；③ 无状态可管；④⑤ 基本不存在 |
| 批处理 / 定时任务（无恢复要求）  | ③ 不处理崩溃恢复，工作单元是 job；④ 通常不需要人在场                  |
| 纯编排框架（如 LangGraph） | 只管 ⑤（以及 ② 的切步）和 ③ 的落盘；① 的渠道、④ 的沙箱审批不管           |

**哪两把不在五段里**（做设计与评估时不能漏）：**成本**（一步花多少、有没有上限——②③ 里埋着线索，但要单独算）与**评测**（怎么知道它做对了——13.3 节）；另外企业级的**治理**（多租户、审计、配额）在第八章。读一家 Agent 时带住五段的问题再加这两项，基本不会漏。

**如果换成「设计或评估一个 Agent 系统」的视角**，顺序是这样的：

| 视角               | 最重要的五问                                                                                   | 用来干嘛            |
| ---------------- | ---------------------------------------------------------------------------------------- | --------------- |
| 读懂运行时（1.3 的五段问题） | 按 ① 入口 → ② 循环 → ③ 状态 → ④ 工具权限 → ⑤ 编排排                                                    | 逐章读机制、横向找差异     |
| 设计或评估系统（更根本）     | ① 定位与任务（替谁干什么，第二章的链）② **上下文**（每轮看到什么、怎么裁）③ 工具与权限（能做什么、谁批准）④ 状态与恢复（存哪、崩了从哪起）⑤ 度量（成本 + 评测） | 白板设计、选型、评审、面试答题 |

注意两套的对应：设计视角里的「上下文」落在运行时视角的 ② ③；「度量」落在运行时视角之外——这正是上一段说「不能漏」的原因。

骨架（五个部位）和尺子（每个部位要问的问题）是「零件名」；下一章回答「为什么每一家长成了不同的样子」——从定位出发，把需求链推一遍。

## 二、从定位到设计：四个样本的需求链

第一章立了骨架（五个部位）和每个部位要问的问题；这一章**只讲「为什么」**。方法只有一条：对每个样本，先问「它的设计定位是什么、替谁解决什么」，再问「为完成什么任务」，由此推出「功能要求 + 硬约束」，最后才落到「设计」和「代价」——**一步步推下来**。把这条链走通，后面每个实现你都知道它为什么必须存在。

先分清两个词：**功能要求是「要做什么」，硬约束是「不能怎么做」**（来自物理、成本、安全、人）——设计是在两者的夹缝里被逼出来的，「不这么做会怎样」就是违反约束的后果。下面 2.2～2.5 每家都按这条链走一遍，每家的表都长这样：**任务 → 功能要求 | 硬约束 → 设计 → 不这么做会怎样**。

![一条因果链怎么读：需求 → 功能要求 + 硬约束 → 设计 → 后果](requirement-chain-example.svg)



### 2.1 四个样本，先一句话说清各是干什么的

| 项目            | 是什么（形态）                        | 官方定位（原话/要点）                                                                                                                                                                                              | 给谁用                                                |
| ------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **OpenClaw**  | 开源应用（TypeScript）               | 「The AI that actually does things. It runs on your devices, in your channels, with your rules.」状态、记忆、凭据都在你的硬件上；一个 Gateway 接到 20+ 聊天渠道                                                                    | 想要一个住在自己电脑上、随时随地找得到的个人（或小团队）助手的人                   |
| **Hermes**    | 开源应用（Python，MIT，Nous Research） | 「The self-improving AI agent」：内置学习闭环——从经验里造技能、用的时候改技能、自己提醒自己把知识写下来、搜自己过去的对话；「run it on a $5 VPS, a GPU cluster, or serverless… not tied to your laptop」                                                  | 同样要个人助手，但希望它**越用越强**、且跑在任何机器上的人                    |
| **OpenHands** | 编码 Agent 的 SDK 与平台（Python）     | SDK：「a unified, type-safe framework for building and deploying AI agents… focused on **statelessness**, **composability**, and clear boundaries between research and deployment」；OpenHands 应用是软件工程 Agent | 想让 Agent 自己干完「改仓库、跑测试」这类编码任务的团队，以及拿它搭别的 Agent 的开发者 |
| **LangGraph** | 给开发者的编排框架，一个库（Python / JS）     | 「Low-level orchestration framework and runtime for long-running, stateful agents」：durable execution、streaming、human-in-the-loop；「does not prescribe prompts or agent architecture」                       | 需要**显式控制状态与控制流**（分支、并行、审批、断点续跑）的开发者                |

为什么是这四个：

- **两个同品类的个人助手（OpenClaw / Hermes）放一起**，才能看清「同样的入口，不同的赌注」会把人带到哪——一个把工程做厚，一个把学习做厚。
- **一个专科编码 Agent（OpenHands）**：长任务、要恢复、要人批准——把「状态与恢复」这一段逼到极致。
- **一个编排库（LangGraph）**：把「多步流程可控、可暂停、可续跑」做成通用原语。
- 为什么不是 WorkBuddy：闭源，看不到源码（官方博客公开了 Harness、上下文工程与 checkpoint 的分层设计，可作架构对照，见 3.11）；它和 OpenClaw 同品类（3.10 节有讨论）。为什么不是 OpenAI Agents SDK：和 LangGraph 同一层但更薄（约 800 行的 Runner + 三态 NextStep），被追问「恢复从哪重跑」时 LangGraph 能给的素材更多。

### 2.2 OpenClaw：定位是「住在你设备上、在你渠道里、随时待命的助手」

**① 定位**：官方原话是「yours, with no catch：状态、记忆、凭据都在你的硬件上」「meets you in the channels you already use：Discord、iMessage、Slack、Teams、Telegram、WhatsApp 和 20+ 更多」。翻译成一句话：**不是一个等你打开网页的应用，而是一个住进你生活里的助手**——你在哪个聊天软件里找它都行，它在你自己的机器上跑，规矩你定。

**② 它要完成的主要任务**：

1. **T1 随时在任一渠道被找到、接着聊**：同一个人的同一段对话，从这个平台换到那个平台不断线。
2. **T2 替你动手办事**：跑命令、改文件、查网页、发消息；装第三方工具（MCP）、按说明书办事（Skills）。
3. **T3 到点自己醒**：定时任务、主动检查有没有值得告诉你的事。
4. **T4 长期记得**：隔天、隔周还记得你、记得项目。
5. **T5 多人、多会话同时用**：一个 Gateway 接多个会话（家人或团队共用）。

**③ 任务 → 功能要求 + 硬约束**

| 任务         | 功能要求（必须能做）             | 硬约束（不能违反）                                            |
| ---------- | ---------------------- | ---------------------------------------------------- |
| T1 任一渠道找到它 | 接 20+ 聊天渠道；一个入口统一路由    | 会话、记忆、权限只能有一份；同一人跨平台要认成同一个人                          |
| T2 替你动手    | 能执行命令、读写文件、发消息；能接入外部工具 | 宿主机就是你的电脑：动作可能不可逆（删错、发错）；输入还可能被注入                    |
| T3 到点自己醒   | 定时器 + 定时任务 + 会话外的触发    | 自主轮次会烧钱；没人看着时不能乱发消息、乱花钱                              |
| T4 长期记得    | 跨会话的长期记忆 + 检索          | 上下文窗口有上限；压缩是有损的；会话会被重置（`/new`；开了 daily / idle 策略时也会） |
| T5 多人多会话   | 同时服务多个会话               | 一个会话的上下文是一条**线性历史**；串行在进程内存里                         |

**④ 硬约束 → 设计**

| 硬约束（来自）               | 设计                                                                                  | 不这么做会怎样                                                              |
| --------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 会话、记忆、权限只有一份（T1）      | 所有入口收敛到一个长期运行的 **Gateway**（单内核）：入站 → 路由 → sessionKey → 会话                           | 每个渠道各起一个 bot、各存各的：同一个人跨平台就失忆，权限与审计没法统一                               |
| 一个会话是一条线性历史（T5）       | 按 sessionKey **分桶**：同桶串行（lane / queue），跨桶并行                                         | 全并行 → 同一会话两条消息交错写历史、互相覆盖；全串行 → 一个人的长任务卡住所有人                          |
| 上下文有上限、压缩有损、历史会重置（T4） | 会话（JSONL 流水）与记忆（Markdown 长期事实）**分家**；压缩前先静默落盘（memory flush）；压缩产出 9 标题结构化 checkpoint | 混在一起：重置会话把记忆清掉，或长历史挤爆上下文；不绑在压缩前，模型「压完才想起要记」，细节已丢                     |
| 动作不可逆、输入可被注入（T2）      | 每次工具调用过**三层闸门**：策略 → 沙箱 → 审批（逐层只收紧）；`elevated` 逃生舱；六类信任边界                           | 只靠模型自觉 = 没防线；只有审批 = 疲劳且会被话术绕；只有沙箱 = 业务规则拦不住。三层各拦一类：调不到 / 跑不坏 / 不点头不做 |
| 自主轮次烧钱（T3）            | 定时任务走隔离上下文；主动检查用主会话、等空闲、没事回 `NO_REPLY`；模型回退                                         | 常驻变成「常驻烧钱 + 常驻打扰」                                                    |

**⑤ 最厚与代价**：最厚是 ① 入口与会话、④ 工具与权限（③ 的「会话与记忆分家 + 压缩前落盘」也是招牌）。代价：常驻有固定成本（7.1 Q4：30 分钟一次主动检查，20 个 agent 一天 960 轮）；单进程单点是默认形态。


### 2.3 Hermes：定位是「会自己变强的个人助手」——同样的入口，不同的赌注

**① 定位**：官方原话「The **self-improving** AI agent… the only agent with a built-in **learning loop** — it creates skills from experience, improves them during use, nudges itself to persist knowledge, searches its own past conversations, and builds a deepening model of who you are across sessions」。运行位置也不同：「run it on a $5 VPS, a GPU cluster, or serverless… not tied to your laptop — talk to it from Telegram while it works on a cloud VM」。

**和 OpenClaw 一比就看清了：入口、渠道、记忆、技能、定时——六件套一样不少，但赌注换了一条**。OpenClaw 赌「状态、并发、权限的工程化」，Hermes 赌「用得越久越强」（注：这是定位叙事，学习闭环两家机制同构，OpenClaw 的 Skill Workshop 默认同样开着；真实差别见 3.14）。

**② 它要完成的主要任务**：基础四条与 OpenClaw 相同（T1 多渠道找到它、T2 替你办事、T3 定时、T4 跨会话记忆），**外加一条新的**：

- **T5* 干过的活要变成可复用的经验**：复杂任务做完，把步骤、坑、验证方法沉淀成技能，下次直接调；用的时候继续改；过时的要淘汰。轨迹还能导出给下一代模型训练（`batch_runner.py` / `trajectory_compressor.py`）。

**③ 任务 → 功能要求 + 硬约束**

| 任务               | 功能要求（必须能做）                                                                                      | 硬约束（不能违反）                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 基础四条（同 OpenClaw） | gateway + 多渠道 + 工具 + cron + 记忆 + 多终端后端（local / Docker / SSH / Modal / Daytona / Vercel Sandbox） | 同左：上下文有限、动作不可逆、单会话线性历史                                         |
| T5* 经验要沉淀        | Agent 能**自己写/改技能文件**（`skill_manage`）；能搜过去的会话（FTS5）；能在**合适的时机**想起该复盘                             | 自动增长的东西会膨胀、注水、过时；上下文 token 有限（技能索引每次都在系统提示里）；用户在等回复，不能让复盘卡住主流程 |
| 跑在任何机器           | 同一个 `AIAgent` 服务 CLI / gateway / ACP / API；终端可换后端                                               | 平台与后端差异不能渗进 Agent 核心                                           |

**④ 硬约束 → 设计**

| 硬约束（来自）            | 设计                                                                                                                                                       | 不这么做会怎样                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 自动长的记忆和技能会膨胀（T5*）  | **记忆硬上限**：`memory_char_limit` 默认 2200、`user_char_limit` 1375（`agent_init.py`）；技能 `description` 限一句话 ≤60 字符（系统提示里的技能索引就靠它）                                | 越写越长：挤爆上下文，技能索引一长就选不中、注意力稀释——「少量精准」好过「大量模糊」 |
| 不能指望用户提醒复盘（T5*）    | **双计数器 nudge**：`memory.nudge_interval` 默认 10 个用户轮；`skills.creation_nudge_interval` 默认 10 次工具迭代 → 触发后台复盘 → 写记忆 / 写技能（`review_signals.py`、`agent_init.py`） | 没人喂就不学，退化成「人写技能」的 OpenClaw 模式               |
| 复盘不能卡住回复、也不能每次都破缓存 | 复盘在后台；**Prompt stability**（系统提示不在对话中变，只在 `/model` 等显式操作时变）→ 命中 prompt cache                                                                              | 每轮改提示 = 缓存全 miss，回复更慢更贵                     |
| 上下文有限              | 可插拔 **ContextEngine**，默认有损摘要（`context_compressor.py`），preflight 检查 >50% 就压；阈值可按模型覆盖；系统提示三层 stable → context → volatile；会话 SQLite + FTS5 检索               | 不压超窗；压了没检索就忘                                |
| 平台无关（跑任何地方）        | 一个 `AIAgent` 类；平台差异只在入口；多终端后端；多 agent 靠 `hermes -p <name>` 独立 HERMES_HOME / 记忆 / 会话 / PID                                                                | 每加一个入口/后端就写一套循环                             |

**⑤ 同物种的相同部分**（逐段对上）：常驻 gateway + 多平台适配器 + 会话路由；「调模型 → 工具 → 回填」；SQLite 落盘 + 压缩 + prompt caching；Markdown 记忆（`MEMORY.md` / `USER.md` / 日记）+ FTS5；`SKILL.md` + 索引渐进加载 + 社区 hub（ClawHub / Skills Hub，都兼容 agentskills.io）；cron、子 agent（`agent/subagents/` + `delegate_task`）、MCP、危险命令审批与配对。

**⑥ 代价**：记忆硬上限牺牲广度（放不下的只能靠 FTS5 检索兜底）；自动写技能有质量风险（所以要 `curator_backup`、要 review）；工程气质更偏研究型产品（`evals/` 下 83 个场景目录、约 7 万测试 / 9.4k 个文件，轨迹回流训练）。

**⑦ 两个有意思的补充**：Hermes 自带 `hermes import-agent openclaw`，能把 OpenClaw 的 `SOUL.md`、`MEMORY.md`/`USER.md`、技能、命令白名单、平台配置甚至 allowlist 里的 API key 导入过来——两家同物种，还在互相抄作业。体量上，OpenClaw 是 TS 大工程的「平台工厂」（69,835 个文件、`src/` 31.5k 个 TS 文件、13.4k 个测试文件、`docs/` 1,328 篇、多 agent runtime 适配、OTel / Prometheus / Postgres、组织级 delegate）；Hermes 是 Python 的「研究型产品」（约 1.43 万 Python 文件）。两份仓库 2026-12-21 浅克隆实测（`~/quant/agent-src/`，HEAD：openclaw `3cbaea1e5`、hermes-agent `4f81c377`）。

**⑧ 展开：学习闭环具体怎么设计（源码级，2026-12 仓库口径）**

前面说 Hermes「会自己变强」，放到机制上是四步加一层维护——每一步都在回答一个具体的工程问题。

![Hermes 学习闭环：干活计数 → 触发 → 后台复盘 → 写回技能与记忆](hermes-learning-loop.svg)

| 步    | 机制                                                        | 关键数值 / 源                                                                                                                                                                                   | 解决什么                                                 |
| ---- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| ① 计数 | 主对话在每轮结束时更新两个计数器（`review_signals.py`）                     | 用户轮距上次记忆复盘；工具迭代距上次技能复盘                                                                                                                                                                     | 记数成本几乎为零，不用扫描历史判断该不该复盘                               |
| ② 触发 | 计数到了 nudge（默认各 10）→ 后台复盘；另有 `/learn` 用户主动要沉淀；curator 空闲维护 | `memory.nudge_interval` / `skills.creation_nudge_interval` 默认 10（`agent_init.py`）                                                                                                          | 「该复盘了」是系统算出来的，不靠用户提醒                                 |
| ③ 复盘 | 后台线程 fork 一个 `AIAgent`，带本次会话快照，问「有没有技能 / 记忆该存或改」          | `background_review.py`；fork 继承父的 provider、model、凭据、缓存提示；工具白名单只有 `memory` + `skills`；写回不进主对话                                                                                                | 复盘不打断正在等我回复的用户、不动主会话与提示缓存；可取消（用户新消息一来就抢占）            |
| ④ 写回 | 复盘通过 `skill_manage(action=create/patch/...)` 写技能、写记忆文件    | `skill_manage` 原子批量（失败整体回滚）、`_skill_mutation_lock`、写前门禁、`skill_ledger` JSONL 账本（前后快照）、`skill_usage` 计数；背景写的技能打 `agent-created` 标记                                                          | 写坏了能回滚、能审计；知道哪些技能是「自己长的」，供后续清                        |
| ⑤ 维护 | curator：空闲触发（不是 cron 守护进程），按活动时间流转技能生命周期                  | `curator.py`：默认 7 天间隔、最短空闲 2 小时；active → 14 天没动 stale → 30 天没动 archived（移进 `.archive/` 可恢复）；pinned 跳过全部自动流转；**只动 curator 管的（`created_by: agent`）**；**永不硬删**；合并（consolidate）opt-in（默认关）、走备份 | 技能不会越长越多；误伤的能 `hermes curator restore` 回来；用户自己写的技能不碰 |
| ⑥ 读回 | 下次会话：技能索引（每个技能一行，`description` ≤60 字符）自动进系统提示；同类任务直接加载    | `learn_prompt.py` 的 HARDLINE 规范；`SKILL_PROMPT_DESC_LIMIT`                                                                                                                                  | 闭环要闭合：写完要能被检索到并选对                                    |

**三条护栏，缺一条闭环就会出事**：

- **有边界**：记忆硬上限 2200 / 1375 字；技能的硬校验（frontmatter 不合格直接拒写）+ `skill_linter` 软提醒；描述 ≤60 字符——因为索引每轮都在系统提示里，写得长等于每轮烧钱。
- **不打断**：复盘只在后台线程（`fail-open`：复盘挂了不影响回复）；用户消息优先；`/learn` 也走「一次提示词直出」，不引入额外蒸馏引擎。
- **可回滚可审计**：写前门禁、JSONL 账本留前后快照、失败回滚；技能生命周期只归档不删除；`curator_backup`。

**为什么不能照抄成「每轮都复盘」**：成本翻倍（每轮多一次 LLM 调用）、延迟、还会因反复改记忆而污染上下文；所以 Hermes 用**计数器 + 阈值**来摊薄。也不能「只存在内存里」：状态落到 `~/.hermes` 的 SQLite + Markdown 文件，进程重启仍在。它的代价也在这：阈值设太高会漏（用户一句话就改的偏好没进记忆），设太低会频繁复盘烧钱——这是一个需要拿「记忆命中率 / 复盘成本」来调的经验参数。

**⑨ 存储与记忆分层：Hermes 是三层，不是两层（2026-12 仓库文档口径）**

别把「2 个记忆文件」当成「2 层记忆」。按层数：Hermes 有 **3 层记忆**（对应 OpenClaw 四层里的前三层），**没有** OpenClaw 的 Prospective（事件条件触发的 standing intents）：

| 层                   | Hermes 载体（位置）                                                                                                                                                                                             | 关键点                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| ① 指令 / 人格层（人写）      | `~/.hermes/SOUL.md`（始终加载，system prompt slot #1）；项目级 `.hermes.md` → `AGENTS.md` → `CLAUDE.md` → `.cursorrules`（**每会话只取一个**，优先级从高到低，从 cwd 向上发现到 git root）；`~/.hermes/config.yaml`（上限、`write_approval`、工具开关） | **规则与人格不在 MEMORY.md / USER.md 里**——这两个文件是 agent 自己写的记忆，不承担治理                                                    |
| ② Curated 记忆层       | `~/.hermes/memories/MEMORY.md`（2200 字符）、`USER.md`（1375 字符）                                                                                                                                                | agent 用 `memory` 工具写；**超限拒写**，由 agent 自己删改；**会话启动时冻结快照**注入，`/new` 或压缩才重建（保 prefix cache）；可开 `write_approval` 闸门 |
| ③ Episodic（会话 + 检索） | `~/.hermes/state.db`（SQLite，WAL）：`sessions`、`messages`（全文，含 tool_calls）、`messages_fts`、`messages_fts_trigram`                                                                                             | 一个库装下会话与索引；`session_search` 纯 FTS5（含 trigram，中文可搜，约 20ms、零 LLM）；**没有 OpenClaw 那种每日日记 markdown**                 |
| ④ Prospective       | **无**                                                                                                                                                                                                     | 没有 standing intents 表；定时 / 主动靠 cron 与 nudge（复盘、写技能）                                                             |

**存储的两个细节**：

- **压缩是「代际归档」，不是删**：in-place compaction 把旧行标 `active=0, compacted=1`、把保留上下文写成新的 `active=1` 行（generation 计数只增）；原行仍在库里，只是默认读 `active=1`。
- **保留期可配**：`sessions.auto_archive` 空闲归档是开关；清理入口 `maintenance.prune_sessions(older_than_days=…)`（文档示例 90 天）。会话全文与 `MEMORY.md` / `USER.md` 仍是两条线。表结构与三层清理（归档 / prune / VACUUM）见下。

**`state.db` 里长什么样、怎么清（2026-12 源码口径）**

一个库装下会话、索引和运行状态，没有第二个文件：

| 组 | 表 | 存什么 |
| --- | --- | --- |
| 会话与原文 | `sessions` · `messages` · `tool_attempts` · `session_model_usage` · `system_prompts` | 一行一个会话 / 一条消息或工具调用；`sessions` 带 `source`、`ended_at`、`message_count`、`archived`、`pinned`、`parent_session_id`（压缩血缘）；`messages` 带 `role`、`content`、`tool_calls`、`active` / `compacted`、`message_uid` |
| 全文检索 | `messages_fts` · `messages_fts_trigram`（+ `*_src` 视图） | external-content 虚表：`content='messages_fts_src'`、`content_rowid='id'`，正文不存第二份，靠触发器 + 重建游标同步；tool 输出只取前 8192 字符；trigram 排除 `cron` / `subagent` 与 delegate 会话 |
| 队列与收据 | `session_admissions` · `worker_executions` · `worker_receipts` · `state_meta` | 幂等收据；`last_auto_prune` / `last_vacuum` 这类节流键也在这里 |
| 网关与租约 | `gateway_routing` · `gateway_heartbeats` · `conversation_generations` · `session_turn_leases` · `compression_locks` · `async_delegations` · `resumable_subagents` · `runtime_epoch` | 路由身份、单写者租约、并发锁 |
| 运行类 | `cron_incidents` · `deliveries` · `executions` · `counter_aggregates` | 不随 prune 清理，通常也远小于 `messages` |

清理要分三件事：**`archive` 只把 `archived` 置 1（行和消息都在，磁盘不变）→ `prune` 真删 `messages` / `sessions` 并连带 FTS 行、收据、路由键与 `sessions/` 下转录文件 → `VACUUM` 或 `hermes sessions optimize-storage` 才把文件变小**。默认 `sessions.auto_prune: false`、`auto_archive: false`，所以「什么都不删」；开启后挂在 gateway 的 housekeeping（`min_interval_hours: 24`、`retention_days: 90`），只删已结束会话，`pinned` / `open` 跳过，归档过的默认不进 prune（要 `--include-archived`）。`DELETE` 只把页标成空闲（freelist）不还盘，所以「删了文件不变小」才是常态；自动 VACUUM 还要满 30 天、空闲页 > 25% 且无其他持有者。

![Hermes state.db 的清理：软隐藏、硬删除、还盘是三件事](hermes-state-db-cleanup.svg)

**`session_search` 的三条检索路由（2026-12 源码口径）**：三条都是词法检索（没有向量），差别只在「怎么切词、走不走索引」：

| 路由 | 用的东西 | 什么时候走 | 代价 / 边界 |
| --- | --- | --- | --- |
| `fts5` | `messages_fts`（external-content，`unicode61` 分词） | 查询里没有 CJK | 按空白 / 标点切词，英文词项、报错串、代号最准；中文整句会被当成一个 token |
| `trigram` | `messages_fts_trigram`（`tokenize='trigram'`，三元字符滑窗） | 含 CJK，且 CJK ≥3 字、每个 CJK token ≥3 字、trigram 可用，且不是被排除的来源（`tool` 行、`cron` / `subagent`） | 有索引的子串匹配，中文与任意中间片段可搜；每个词至少 3 字，`广西 OR 桂林` 这种 2 字词切不出 trigram |
| `like_scan` | `m.content LIKE '%词%'` 全表扫（`content` / `tool_name` / `tool_calls`） | 短 CJK 词（<3 字）、trigram 不可用、FTS 索引 `stale`（重建游标落后 / 被别的进程占着）或损坏、或显式查 `tool` 行 / `cron`·`subagent` | 一定能命中但最慢，逐行扫 |

- **trigram 不是新东西**：SQLite FTS5 自带的 tokenizer，把文本切成连续 3 字符的滑窗（`中国人民银行` → `中国人` · `国人` · `人民` · `民银` · `银行` …），查询串同样切 —— 等于「带索引的子串搜索」，这样中文不用空格也能命中中间片段，不必退到全表 `LIKE`。`unicode61` 也是 FTS5 自带的。
- **不是三套系统，是一条降级链**：`fts5`（最快）→ `trigram`（有索引的子串）→ `like_scan`（兜底全表扫）；`like_scan_fts_stale` 是 FTS 索引过期时的专用兜底路径。
- **英文还会补两级**：`unicode61` 会把连写的中英混排整串当一个 token（`修改youer服务端` 搜 `youer` 会空）→ 零结果时用 trigram 再试一次（≥3 字符 token）；再不中就把隐式 AND 放宽成 OR（`Sarah standup scheduled` 缺一个词也能中）——显式 `OR` / `NOT`、单词、CJK 查询不放松。

**和「存 JSON 文件」的区别**：`state.db` 是关系库，不是一个大 JSON。过期与否由 `WHERE` 条件决定（`ended_at` / `last_activity_at` / `archived`），删一批旧会话是行级 `DELETE ... WHERE`，不用把整个文件读出来改完再写回；`idx_messages_session`、`idx_sessions_effective_activity` 这类索引让「按会话取」「按时间筛」都不全表扫；按 `parent_session_id` 沿血缘整条删也只需一次 join。代价在另一头：SQLite 仍是单写者（WAL 下也只有一个写者）、`DELETE` 不还盘要 `VACUUM`（独占重写整库），`state.db` 一味变大还会拖慢 FTS5 插入、`/resume` 列出和 insights 查询——所以「好过滤」不等于「不用清理」。

**与 OpenClaw 四层一比**：Instructions 有三处对应（SOUL / 项目上下文 / config），Curated 同思路（硬上限 vs 预算截断），Episodic 用「SQLite + FTS5」替代「日记文件 + transcripts」，**少的是 Prospective**。再加 `SKILL.md` 技能（可算 procedural 记忆）和可选外部 memory provider（Honcho / mem0，与内置并存不替代）。

**除了 Prospective，两家在记忆存储上还有四处不一样**（骨架相同 ≠ 设计相同）：

- **容量治理**：OpenClaw 无硬字符上限，靠引导文件预算、注入副本截断；Hermes **硬上限 2200 / 1375 字符、超了拒写**，逼 agent 当场删改。
- **Episodic 形态与检索**：OpenClaw 有每日日记 markdown + transcripts，`memory_search` 混合检索（向量 + BM25 + 30 天半衰期 + importance + MMR）配 provenance 来源标记；Hermes 没有日记，只有 `state.db` 会话全文 + FTS5（trigram），无向量、无衰减、无来源列。
- **注入策略**：OpenClaw 启动 bootstrap 注入 + 语义命中（≥0.65）的触发式注入 + 项目记忆块；Hermes 会话启动**冻结快照**，中途写进记忆的本次会话看不到，要 `/new` 或压缩才重建（为保 prefix cache）。
- **写入时机与压缩**：OpenClaw 在压缩前自动 memory flush 写日记、checkpoint 9 标题原地更新、原文全留；Hermes 靠 `memory` 工具 + 后台复盘 nudge + `write_approval` 闸门，压缩是 in-place 代际（`active=0/1`）。另：OpenClaw 有 project 注解与 provenance 防投毒；Hermes 靠 per-profile `HERMES_HOME` 隔离 + 可选外部 provider。

**⑩ 定时任务（cron）不靠记忆层，自己就是一套子系统（2026-12 仓库文档口径）**

「没有事件流 / standing intents 那一层」不等于没有定时任务——Hermes 的 cron 是独立子系统：

- **存储**：`~/.hermes/cron/jobs.json`，原子写（写临时文件再 rename）。每条 job：`id`、`name`、`prompt`、`schedule`（相对延迟 / interval / 5 段 cron 表达式 / ISO 时间戳）、`skills`、`deliver`（回原聊天 / 本地文件 / 平台目标）、`repeat`、`state`（scheduled / running / paused / completed）、`next_run_at`、`last_run_at`、`last_status`、`model`…；另有 per-job `timezone` 与 `grace_minutes`，以及一个小 `notepad` 游标（上次处理到哪，16 KiB/值）。
- **调度**：gateway 里一个后台线程**每 60 秒 tick**（`cron/scheduler.py`）：拿文件锁（防重叠）→ 读全部 jobs → 筛出 `next_run <= now && state == scheduled` → 置 running → 跑 → 交付 → 算下一次 `next_run` → 写回。`cron.provider` 可换外部调度（如 scale-to-zero 的 chronos），缺失则回退内置。重启间隙有「missed-occurrence」补跑规则。
- **执行**：每个 job 在**全新、无历史的 AIAgent session** 里跑（但持久记忆 `MEMORY.md` / `USER.md` 照常加载）；附带技能按序注入；提示词必须自包含（cron 任务不能反问用户）；cron 工具集被禁用（递归护栏，防任务里再建任务）；输出**不镜像**进主聊天历史。
- **出口**：`cronjob_manage` 一个工具管 create / list / update / pause / resume / run / remove；脚本可 no-agent 模式跑（零 LLM）；webhook 路由可带 `cron_job` 实现**外部事件触发**（不是时间触发）。产物保留最近 50 个（`cron.output_retention`）。

对照 OpenClaw：它的 Prospective 层（standing intents）是「**事件条件**触发的记忆」——每条入站消息过规则 prefilter，命中就注入（每轮 ≤3 条）；定时靠另一套 automation jobs / cron。Hermes 没有「意图表」，但时间触发和事件触发（webhook）都走自己的 cron 子系统。**两家的定时任务都不依赖记忆层，记忆层只是让任务跑的时候能读到长期事实。**

**⑪ 提取规则与容量边界：一次复盘写哪三处、各自靠什么限住（2026-12 公开文档与源码口径）**

先纠一个常见误解：后台复盘不是把会话压成摘要，而是**带着会话快照，按两条评审规则判断「有没有该存的记忆 / 该改的技能」**。技能与记忆由同一趟复盘产出，但**计量是两条独立计数器**——用户轮 → 记忆线，工具迭代 → 技能线——各自到阈值（`memory.nudge_interval` / `skills.creation_nudge_interval`）触发。

![Hermes 复盘提取规则：技能评审讲升级顺序，记忆评审讲不写什么](hermes-extract-rules.svg)

| 评审规则 | 具体怎么做 | 不这么做会怎样 |
| --- | --- | --- |
| 技能升级顺序 | 先改本轮已加载的技能 → 再改现有「伞形」技能 → 往伞下加支持文件 → 最后才允许新建 | 技能越建越多、同题材重复造轮子，索引膨胀 |
| 名字必须类级别 | 不能是某个 PR 号、某次排错的日期 | 带一次性信息，下个任务永远复用不上 |
| 改前先重读 | 改已有技能前先 `skill_view` 重读，否则 `skill_manage` 拒写 | 凭记忆改坏文件；对话里引用的旧内容不算数 |
| 记忆只存有依据的 | 不从话题或语气推断性格与水平；一次性请求不算长期偏好（除非用户说「以后都」） | 噪音写进每次都会注入的常驻记忆，每轮都烧钱 |
| 同一事实只写一处 | 同一条事实不能同时进 MEMORY.md 和 USER.md | 曾把两个库都顶满（源码注释引的 #30220） |
| 流程归技能、不归记忆 | 任务专属的步骤与坑点写进技能 | 常驻记忆变成操作手册，挤掉真正的长期事实 |

**写回就三个去处，判据各一句话**：

![Hermes 写回三个去处：MEMORY.md、USER.md、SKILL.md 各管一类](hermes-write-targets.svg)

| 写哪 | 存什么 | 一句话判据 | 量化场景举例 |
| --- | --- | --- | --- |
| `MEMORY.md`（≤2200 字符） | agent 自己的笔记：环境事实、项目规范、工具怪癖、踩过的教训 | **换任何人来都成立吗？** | 数据未复权；回测目录在 `~/quant/strategies`；取数 cookie 过期会 401；回测前先校验复权口径 |
| `USER.md`（≤1375 字符） | 用户画像：身份、角色、偏好、沟通风格 | **只关于这个人吗？** | 先说结论后给依据；偏好夏普不看收益；未确认前不要直接下单 |
| `SKILL.md` | 程序性记忆：可复用的步骤、适用条件、坑点 | **下次同类活能照做吗？** | A 股 T+1 回测流程：取数 → 复权校验 → 口径写进参数 → 跑三窗口 → 出对照表 |

一句记法：**世界的事进 MEMORY，人的事进 USER，活的事进 SKILL**。会话全文在 `state.db`（原始记录，不是提取出来的）；`SOUL.md`、项目级 `AGENTS.md` / `.hermes.md`、`config.yaml` 永远由人写，自动提取不碰——「会自己变强」指的是记忆与技能，不是改人格和规则。

**容量与数量限制：记忆有硬上限，技能没有数字上限**——这是两者最容易被问混的一点：

![Hermes 技能没有数量硬上限：单条大小、索引预算、条件激活、生命周期四层软约束](hermes-skill-limits.svg)

| 维度 | 记忆（MEMORY.md / USER.md） | 技能（SKILL.md） |
| --- | --- | --- |
| 上限形态 | **硬上限**：2200 / 1375 字符，超了直接拒写，由 agent 自己删改 | **没有「最多 N 个」的硬闸**；只有单条大小限制：`name` ≤64、新建 `description` ≤60（兼容上限 1024）、正文 ≤100,000 字符 |
| 靠什么收敛 | 拒写（`write_approval` 可再拦成人工确认）+ 自己删改 | 四层软约束：① 索引预算（每轮一行，description 按 `index_desc_limit` 截断，默认 60、范围 60–1024）② 条件激活（`platforms` / `requires_toolsets` / `fallback_for_*`，不适用就不进索引）③ 按类别压行（`compact_categories`，先压不活跃类别）④ curator 生命周期 |
| 贵在哪 | **写进来就贵**：每次会话都注入 system prompt | **留在索引里才贵**：正文空着不花钱，索引行每轮都进系统提示（实测索引约 3KB；250+ 技能 ≈ 6k token 固定开销） |
| 谁在写 | agent（`memory` 工具 / 后台复盘） | agent（`skill_manage`，打 `agent-created`）**+ 人**（手写 / Hub / 导入） |

curator 那条再记准一点：它**只动 `created_by: agent` 的技能**——默认 7 天间隔、最短空闲 2 小时后巡查；14 天没人看 → `stale`，30 天 → `archived`（移进 `.archive/`，可用 `hermes curator restore` 找回）；`pinned` 跳过全部自动流转；合并（consolidate）默认关；**永不硬删**；**用户手写的技能不碰**。

所以两边是相反的取向：**记忆是「写进来就贵，所以先拒写」；技能是「写进去不贵，留在索引里才贵，所以没人用就退出索引」**。自动增殖的问题不靠「拒绝创建」解决，靠「**没人用的技能沉下去**」。

**人工可以加技能，四条路**：

1. **手写**：在 `~/.hermes/skills/<category>/<name>/SKILL.md` 写 frontmatter（`name` / `description` / 可选 `platforms`、`requires_toolsets` 等）+ 正文；
2. **从 Hub 装**：`hermes skills browse --source official`、`hermes skills install official/security/1password`、`hermes skills install openai/skills/k8s`、ClawHub / LobeHub / 直接 URL；`hermes skills search / check / update`；
3. **挂外部目录**：`~/.hermes/config.yaml` 的 `skills.external_dirs`（如多工具共享的 `~/.agents/skills`；同名时本地目录遮蔽外部版本）；
4. **导入**：`hermes import-agent openclaw` 把 OpenClaw 的技能一并搬过来。

人工写的与 agent 写的**同处一个索引**（都是 `~/.hermes/skills/`，库是「主目录 + 唯一可信来源」），区别只在 curator 只动 agent 创建的那一批。另外每个已装技能自动成为斜杠命令（`/arxiv fin recent papers...` 这种），也可以按 `blueprint` 字段挂上 cron 变成定时任务。

一句话口述：**Hermes 的提取不是实时蒸馏，是计数器到了在后台起一个只带 memory / skills 两件工具的 agent 复盘；记忆是硬上限拒写，技能没有数量上限但被索引预算和 curator 生命周期收敛；人也能写技能，只是 curator 不碰人的。**

**两家记忆路线对照：OpenClaw 强在陈述性记忆，Hermes 强在程序性记忆**

一句话：**OpenClaw 强在陈述性记忆（记得住多少你的事），Hermes 强在程序性记忆（自动把做法固化成 SOP），两家的投入点根本不在同一层。**

| | OpenClaw | Hermes |
| --- | --- | --- |
| 存什么 | 陈述性记忆：用户画像（`USER.md`）、长期事实与决定（`MEMORY.md`）、按日日记（详细上下文） | 陈述性短记忆（2200 / 1375 字符硬上限）+ 程序性记忆 `SKILL.md`（步骤、适用条件、坑点） |
| 怎么回到上下文 | 混合检索（向量 + BM25）按需捞，另加 trigger 词 / 正则两条宿主自动注入 | 记忆**每次全量在 system prompt**，必然生效；技能只在索引里占一行，靠模型读目录后 `skill_view(name)` |
| 容量 | 几乎不设限，靠检索自适应 | 记忆硬上限拒写；技能没有数量上限，但索引线性膨胀，靠 curator 过期归档 |
| 谁在写 | 模型自己写日记、压缩前 `memoryFlush` 落盘 | 双计数器 nudge → 后台复盘 agent 自动提炼 / 修改技能 |
| 强项 | 记得住多少细节 | 把一次好流程固化成 SOP，并保证每次开场就带着 |

两处校准：Hermes 并非「压缩做得好」，而是**把容量锁死、超限拒写**，逼模型只留每次都用得上的；技能也并非「按使用情况新增」（新增来自后台复盘），按使用情况走的是 curator 的**淘汰**——14 天没人用标 `stale`，30 天移入 `.archive/`。

### 2.4 OpenHands：定位是「把编码任务干完的软件工程 Agent SDK」

**定位**：官方说法是「a unified, type-safe framework for building and deploying AI agents … focused on **statelessness**, **composability**…」；应用本身就是软件工程 Agent（读代码、改代码、跑测试）。四个 Python 包：`openhands.sdk` 核心、`openhands.tools` 工具、`openhands.workspace` 工作区、`openhands.agent_server` 远程服务。

**核心问题：同一个大模型，为什么编码 agent 比 OpenClaw 这类通用 agent 强很多？**

模型决定上限，**harness**（模型外面那圈程序）决定能发挥出多少。编码 agent 的 harness 只围绕一件事调校：**让每一步改动都能被程序客观验证，并且几百步不丢进度**。它靠三件事，分别解决「写得对」「跑得稳」「少出低级错」。

**一、写得对：小步修改，每步验证**

没有哪个机制能「保证」最终一定对，靠的是把错误尽早暴露：改一小处就跑一次测试 / 编译，红灯当场回头修，不让错误叠到几百步之后。程序能不能跑是客观裁判，这是编码比写报告更容易做稳的根本原因。两个配套：

- **上下文管理**：不整仓塞给模型，按需读文件；历史太长就压成摘要（4.4），窗口留给代码和报错。通用 agent 每轮系统提示还要装人格、记忆、渠道说明（OpenClaw 的 bootstrap 文件单文件上限 2 万、合计约 6 万字符）。
- **提示与模型适配**（行业通行情况）：提示按「探索 → 复现 → 修改 → 验证」写；模型厂商常在编码 harness 里做后训练，harness 越贴近训练分布越准；再加上 SWE-bench 这类可量化基准，harness 能对着分数反复调。

![同样 12 步修改，第 3 步改错了：只在最后验证 vs 每步都验证](coding-agent-verify-each-step.svg)

**二、跑得稳：每一步都记进一本只追加的流水账**

这就是文档里说的「不可变事件」：每做一件事（读文件、跑测试、收到结果）就在账本末尾记一行，旧行永远不改不删。Agent 自己不存状态，每一步都是「读账本 → 拼出要给模型看的内容 → 调模型 → 把新结果记回账本」。它保证几百步能跑完，**不会让代码更对**。三个「如果」：

- **如果崩了**：新进程把账本从头读一遍，回到崩溃前的状态，最多重跑最后一步，不是几百步从头来。
- **如果超窗**（历史太长，模型装不下）：往账本里**再追加一行摘要**，下一轮只把「任务 + 摘要 + 最近几条」拼给模型看；旧行不删，仍可重放、可审计（4.4）。这就是「压缩成一个事件」。
- **如果被打断 / 要人点头**：「等确认」写成会话状态（`WAITING_FOR_CONFIRMATION`），人隔几分钟再回来点头，进度也不丢（4.6）。

![事件流水账与压缩：磁盘上的完整记录 vs 模型这一轮看到的视图](coding-agent-event-log.svg)

**三、少出低级错：每个工具一张表单**

模型给工具的参数是自己生成的，常常写错。「强类型契约」就是给每个工具定一张表单：哪几个字段、是文字还是数字、哪些必填；不合格就不执行，直接退回并说明哪里错，模型下一步自己改正（4.5）。它只防参数写错，不决定逻辑对不对。工具还带「只读 / 会改东西」标签，危险动作先暂停等人点头；执行环境可换（Local → Docker → Remote，4.7）。

![强类型契约：参数写错时，没有契约 vs 有契约](coding-agent-tool-contract.svg)

**四、和 OpenClaw / Hermes 比，差在哪**

| 维度 | 编码 agent（OpenHands） | 通用 agent（OpenClaw / Hermes） |
| --- | --- | --- |
| 主循环 | 「改 → 测 → 报错回灌 → 再改」就是循环本身 | 循环是通用的，不专为验证改动设计；是否跑测试取决于提示词和模型 |
| 工具 | 围绕代码：读写文件、bash、搜索；每个都有表单和风险标签 | 单个工具不差（有 `edit`、`apply_patch`、`exec`），但同一张列表里还有消息、渠道、浏览器、定时，目标不聚焦 |
| 长任务 | 几百步按事件落盘，崩了续跑 | 面向一问一答 + 定时的会话；长任务能做，但不是围绕「不丢进度」设计 |
| 度量 | 有 SWE-bench 这类客观分数，可对着调 | 没有（3.13：两家都没有产品级评测） |

这不等于「通用 agent 做不了」：OpenClaw 可以通过 ACP agents / Codex harness 把编码交给专门的编码运行时（`docs/tools/acp-agents.md`）——**差距在 harness，不在模型**。

**五、哪些是通用思路，哪些是 OpenHands 的选择**

- **通用思路**：小步验证、工具参数校验、历史压缩、危险动作确认、沙箱执行，几乎所有编码 agent 都有（其它 agent 的内部实现我没有逐个核对源码，这里按通行做法归类）。
- **OpenHands 的具体选择**：**日志是唯一真相、Agent 无状态**（一切状态靠重放事件得到）；用 Pydantic 的 `Action` / `Observation` 做契约并自动风险分级；压缩作为 `Condensation` 事件追加；确认做成会话状态；`Workspace` 抽象换环境。

**六、做不到的与代价**：测试没覆盖的地方发现不了错；测试本身写错了也会「通过」；理解错需求时测试可能照样全绿，所以复杂改动最后仍要人看一遍 diff。代价是日志线性膨胀、读放大，每步都要从事件重建视图。

### 2.5 LangGraph：定位是「给开发者的底层编排运行时」

**① 定位**：官方原话「A **low-level orchestration framework and runtime for long-running, stateful agents**」——持久执行（durable execution）、流式、human-in-the-loop 是它的三件套；并且「**does not prescribe prompts or agent architecture**」，你需要「explicit control over state and control flow」时才用它。

**② 它要完成的主要任务**：

1. **T1** 开发者用「图」描述一个有分支、并行、人工节点的流程——节点可以是手写的确定性代码，也可以是 LLM 步骤。
2. **T2** 流程要长跑：崩了从最近处续跑，进度能流式看。
3. **T3** 人能介入：流程中途暂停、检查或改状态、再继续。
4. **T4** 不规定你怎么写 Agent——只给编排原语。

**③ 任务 → 功能要求 + 硬约束 → 设计**

| 任务                   | 功能要求 + 硬约束                          | 设计                                                                                      | 不这么做会怎样                                              |
| -------------------- | ----------------------------------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| T1 流程有分支 / 并行 / 人工节点 | 要能表达任意流向；**硬编码 if/else 改一处动全身**     | 把流程画成**图**（State / 节点 / 边；条件边 / `Command` / `Send` 扇出）                                  | 分支一多改一处动全身，也没法并行                                     |
| T1 并行节点要写同一份状态       | 要能并行；**但完成顺序不定**                    | 状态是带 **reducer 的 channels**，由它决定怎么合并                                                    | 后写覆盖前写丢增量；结果依赖调度时序，不可复现                              |
| T2 崩了能从最近处续跑         | 要可恢复、重跑范围可预期；**但不能每步全量存**           | 每个**超步**边界打 checkpoint；恢复 = 从最后超步继续                                                     | 每步都存 → 写放大；只在最后存 → 全丢                                |
| T3 中途停下等人            | 要能暂停、恢复、改状态再继续；**但函数栈跨进程不可序列化，停不住** | `interrupt()` 抛起暂停、`Command(resume)` 送回回答，**节点从头重跑**（所以之前的副作用必须幂等）；`recursion_limit` 兜底 | 想「从暂停那一行继续」就得序列化调用栈，跨进程极脆弱；重跑 + 幂等是工程上唯一现实解          |
| T4 不规定架构             | 库只管编排，不绑 prompt                     | 节点就是你自己的函数；prompt、Agent 架构不碰                                                            | 绑死架构就成了框架而不是库（要更高层就用 Deep Agents / LangChain agents） |

**④ 最厚与代价**：最厚是 ⑤ 编排与恢复、③ 状态与记忆。代价：简单场景是过度设计（5.6 节：单 Agent 单循环别上它）。

### 2.6 横向对照：四条需求链放在一起

![四个样本：定位 → 主要任务 → 最厚的设计](four-samples-demand-chain.svg)

一句话记住分工（也是全篇的读图钥匙）：

> **OpenClaw 教你怎么把 Agent 接进真实世界**（渠道、会话、边界）；**Hermes 教你怎样让它越用越强**（nudge、复盘、写技能）；**OpenHands 教你怎么让一个长任务不丢状态**（日志、压缩、确认）；**LangGraph 教你怎么把多步和人工节点编排成可控流程**（图、超步、中断）。

考前只扫一眼的速查表：

| 项目        | 形态               | 一句话定位               | 如果只记一件事                                   |
| --------- | ---------------- | ------------------- | ----------------------------------------- |
| OpenClaw  | TypeScript，自托管应用 | 住在你设备上、在你渠道里的常驻个人助手 | 同一 sessionKey 串行，不同 sessionKey 并行；会话不是记忆  |
| Hermes    | Python，自托管应用     | 会自己变强的个人助手（学习闭环）    | 双计数器 nudge → 后台复盘 → 写技能；记忆硬上限 2200 / 1375 |
| OpenHands | Python，Agent SDK | 事件溯源的软件工程 Agent     | 事件日志是唯一真相，状态和视图都是重放出来的                    |
| LangGraph | Python / JS，编排框架 | 有状态图编排              | 超步边界落 checkpoint；恢复时节点从头重跑，所以必须幂等         |

### 2.7 划一条常被问的边界：通用助手 vs 专业编码 Agent

读完 2.2～2.5 四条需求链，很容易冒出一个问题：**OpenClaw 也是通用个人助手，也会写代码、写文档——那它跟 OpenHands 这类专业编码 Agent 差在哪？** 答案不是「谁更强」，而是：**同一副骨架，加厚的位置不同；加厚位置不同，是因为需求链不同**（就是本章开头那条推理链）。

- **通用助手的需求**：随时来消息、跨渠道找我、替我处理杂事（聊天、查资料、跑个脚本、改个文档、写段代码）。
- **编码 Agent 的需求**：把一个几百步、要改仓库、要跑测试、改前要人批的活干完。

需求不同，硬约束就不同，于是六处设计分叉：

| 维度      | OpenClaw（通用个人助手）                          | 专业编码 Agent（OpenHands / Claude Code / Aider）                          | 差在哪                                 |
| ------- | ----------------------------------------- | -------------------------------------------------------------------- | ----------------------------------- |
| 工具面     | 通用 exec / 读写文件 + Skill 教它用外部 CLI          | 按行读、精确 diff/patch 编辑、ripgrep / AST / LSP 搜索、持久 shell、测试运行、git 操作     | 写代码吃「精确编辑与搜索」的效率；通用 exec 容易退化成整文件重写 |
| 环境与权限   | 默认收紧（策略 → 沙箱 → 审批，elevated 是逃生舱）；宿主就是你的电脑 | 每任务一个容器 / 工作区，仓库挂进去，git 当撤销键；沙箱内允许大动作                                | 通用助手在宿主放开代价高，收紧又难干活；编码 Agent 用隔离换自由 |
| 任务时长与状态 | 会话形态：轮次、压缩、可选每日/空闲重置；长任务不是甜点              | 几百步长任务：事件日志 / 检查点、压缩留头尾、大结果外置                                        | 「几小时的活」在状态恢复与压缩策略上差一个量级             |
| 反馈闭环    | 跑命令看输出 + 模型自查                             | 编译 / 测试 / lint / git 就是客观 oracle，改完立刻验证（Aider 编辑 → lint → 反思，默认 3 轮） | 代码可验证性高，专业 agent 把它做成自动闭环           |
| 人机评审    | 聊天里回一段话 + 偶尔审批                            | 每步 diff 预览 / Plan-Act 审批 / 每步 git commit                             | 大 diff 在聊天里很难评审                     |
| 并发与隔离   | 按 sessionKey 串行；两个会话可能同时动同一目录（推演：没有仓库级锁）  | 每任务独立容器 / 分支，天然隔离                                                    | 同一仓库并发写需要仓库级锁，通用助手默认没有              |

**那直接回答：个人最常干的写代码、写文档，它到底胜任吗？**

**结论：能胜任「个人级」，不能胜任「专业级」。** 个人级 = 一次性、文本级、错了重来成本低；专业级 = 要正确、可维护、可回滚、有人 review、有验收。分档看：

| 个人任务                                  | 日常占比 | OpenClaw 胜任度        | 卡在哪                                   |
| ------------------------------------- | ---- | ------------------- | ------------------------------------- |
| 文档：写 / 改 md、会议纪要、周报、查资料整理             | 高    | **胜任**              | 无（exec + 读写 + 搜索 + Skill 正好够）         |
| 文档：出 docx / xlsx / pptx 成品            | 中    | **半胜任（草稿级，需人收尾）**   | 没有格式级工具链，也没有「渲染 → 看效果 → 改」的验收闭环       |
| 代码：一次性小脚本、数据处理、自动化（批量改名、转格式、爬点东西、画个图） | 高    | **胜任**              | 无（几十行、跑一下看结果，个人助手的主场景）                |
| 代码：小项目里改个 bug、加个小功能                   | 中    | **勉强**（要人仔细 review） | 精确编辑 / 代码搜索工具弱（容易整文件重写）；聊天里没有 diff 评审 |
| 代码：大仓库长任务、跨文件重构、陌生代码库                 | 低    | **不胜任**             | 无专用工具面、无长任务状态机、宿主上无隔离容器、无测试闭环         |

为什么会这样：个人日常的「写代码 / 写文档」绝大多数落在前四行——短、一次性、不需要严格验收、错了重来就好，正好不需要长期状态、隔离沙箱、测试 oracle 和 diff 评审，也就是 1.2 骨架图里它没加厚的那几段。真正做不到的是「专业级」那两行，而那本来也不是个人助手的设计目标。

**判据三问**（拿不准时问这三句）：**做多久？**（分钟级还是一次性 vs 几百步长任务）**错了能重来吗？**（发出去就收不回 vs 文件还在可重写）**要不要交差？**（能用就行 vs 要过测试 / 格式验收 / 有人 review）。三个都轻 → 它胜任；任一个重 → 该委派。

**那怎么用才对**：把重的那两行转出去——编码任务挂 coding CLI / 子 Agent（Claude Code、Codex、Aider），文档成品挂格式技能（pptx / docx / xlsx 库 + 渲染自检）。这时 OpenClaw 负责收单、记忆、调度、汇报，不负责硬干。

一句判断：**OpenClaw 是「全科门诊」——覆盖广、能转诊；专业编码 Agent 是「专科手术室」——工具、环境、评审、反馈全为代码优化。** 合理的架构不是把手术塞进门诊，而是门诊做总控。

所以以后遇到「两个 Agent 有什么不同」这类问题，不用背结论，回到本章开头那条链问四句：**它替谁干什么？要做什么？不能违反什么？于是加厚了哪一段？**

### 2.8 接下来怎么读：顺序与每章在回答什么

**推荐顺序：三遍走，不按目录平推。** 每一遍都带着同一条链（定位 → 任务 → 要求与约束 → 设计 → 代价）去读，读完一家当场产出一页笔记（定位 / 硬约束 / 最厚段 / 代价 / 可抄回 TradingAgents 的一件事），产出不了就等于没读。

| 遍                   | 读什么（顺序）                                                                         | 目的                                                                      | 读完要能回答                                  |
| ------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------------------- |
| **第一遍 · 立骨架**       | 第一章 1.1 → 1.3（骨架 + 每段的问题）→ 2.1（四个定位）→ 2.2 OpenClaw（当完整样例走一遍链）         | 学会用 1.3 那张表逐段问问题（入口 / 循环 / 状态 / 工具权限 / 编排）；顺手建立「渠道 / 会话 / 记忆 / 权限」的日常直觉 | 不看稿说出：一个 while 循环的四个接口 + 五把尺子           |
| **第二遍 · 纵读三家**      | 三（OpenClaw）→ 2.3（Hermes，只对比差异：nudge、记忆上限）→ 四（OpenHands）→ 五（LangGraph）           | 每章按「全貌 → 一条主流程 → 独门机制 → 取舍与 60 秒口述」读；一家读完过 11.1 的基础 10 题对应部分            | 每家 60 秒口述；每家的「最厚一段」是哪段、代价是什么            |
| **第三遍 · 横向 + 落回自己** | 六（总表、选择链、抄回四件事）→ 13.3（评测）→ 11 章自测 → 7（失效边界）→ 9（翻十倍）→ 10（设计题）→ 8（企业横切）→ 12（够用判据） | 把三家放进一张表比；再把视角拉回 TradingAgents：缺什么、先补什么                                 | 任意两案能说出「选 X 不选 Y，因为 Z」；能当场做一道 10.x 的设计题 |

**为什么是这个次序**：

- **OpenClaw 放第一家**：需求最日常（聊天、发消息、记事），最容易建立直觉——「同一个 sessionKey 串行」这类设计不用学就能想到反例。
- **Hermes 紧跟着对比读、不单独占一轮**：和 OpenClaw 同物种，只在 2.3 看差异（学习闭环、记忆硬上限），省一轮时间。
- **OpenHands 第二家**：它最「硬」（事件溯源、压缩、确认态），正好接在 OpenClaw 讲完记忆与压缩之后往上走。
- **LangGraph 放最后**：最抽象（图、超步、interrupt），而且它是「框架」不是「应用」，先把两个应用读透再看框架的抽象会轻松得多。
- **深水区（七～十、十三章）放最后**：没读懂机制时看失效边界和设计题，像背答案；读完机制再看，才是「给自己的理解做压力测试」。

**每章在回答什么**（当索引查，不当阅读顺序）：

| 章         | 回答的问题                                                           | 读的时候带住这句                           |
| --------- | --------------------------------------------------------------- | ---------------------------------- |
| 二         | 骨架长什么样？每个部位要问什么？                                                | 这一百行循环里，哪些是「可以换别人实现」的接口？           |
| 三 / 四 / 五 | OpenClaw / OpenHands / LangGraph：全貌 → 一条主流程 → 独门机制 → 取舍与 60 秒口述 | 这段机制在我的 TradingAgents 里有没有对应物？缺什么？ |
| 六         | 横向对照、选择链、能抄回 TradingAgents 的四件事                                 | 如果只抄一件，抄哪件？                        |
| 七～十       | 失效边界、企业横切、翻十倍、开放设计题                                             | 哪个机制在什么条件下会坏？                      |
| 十一～十三     | 自测、够用判据、框架之下的工程难点                                               | 哪条判据我还过不了？                         |

**不要这样读**：从第三章开始逐章平推到底（没有主线，读完就忘）；或者一上来翻第七章的深挖题（会看得很「懂」，其实是在背结论）；或者把四家各读一遍却从不对照（横向对照那一步才是把知识变成判断力的地方）。

## 三、OpenClaw：gateway-first 的常驻助手

### 3.1 全貌：多入口 + 单内核

OpenClaw 的赌注是：**一个长期运行的 Gateway 拥有所有入口、会话、路由和自动化**。渠道再多、平台再杂，收敛进来只有一条流水线。

![OpenClaw 的分层架构](openclaw-architecture.svg)

读图三句话：

- 所有入口（聊天渠道 + Webhook + 自动化任务：定时 / 主动检查）都收敛到「入站消息 → 路由 → 会话」这一条路。
- Gateway 既是控制平面也是唯一数据源：会话存在它这里，客户端（Mac 应用、CLI、Web UI）只查不写。
- 工具调用默认要过「工具策略 → 沙箱 → 审批」三层闸门（3.8 节细讲）。

**先认一遍磁盘上的文件（后文会反复回到这几处）**

OpenClaw 的东西落在两处：`~/.openclaw/`（配置与运行状态）和 agent 的工作区 `~/.openclaw/workspace/`（它的家，可以进 git）。

```text
~/.openclaw/
├── openclaw.json                 ← 主配置（JSON5）：所有「设定」
├── state/openclaw.sqlite         ← 共享运行状态：审批/授权、配对、MCP OAuth、共享模型凭证
├── agents/<agentId>/agent/
│   └── openclaw-agent.sqlite     ← 每个 agent 的库：会话行、transcript、会话级开关、记忆索引
├── credentials/                  ← 渠道凭证（WhatsApp 等）
├── skills/                       ← 托管技能
└── sandboxes/                    ← 沙箱工作区副本

~/.openclaw/workspace/            ← agent 的家：规则、人格、记忆、工作文件
├── AGENTS.md · SOUL.md · USER.md · MEMORY.md · IDENTITY.md
├── memory/YYYY-MM-DD.md
└── skills/                       ← 工作区技能（优先级最高）
```

| 想改什么 | 去哪看 |
| --- | --- |
| 渠道/账号、多 agent 绑定、模型、工具策略（`tools.allow/deny`、`tools.exec.mode`）、沙箱、`session`、`mcp.servers`、cron | `openclaw.json` |
| 审批策略与「永久允许」授权、渠道配对白名单、MCP OAuth token、共享模型凭证 | `state/openclaw.sqlite` |
| 会话行（含**会话级工具开关**）、transcript、记忆索引 | `agents/<id>/agent/openclaw-agent.sqlite` |
| agent 是谁、记得什么、怎么做事（每个 md 的职责见 3.4 记忆层那张表） | `workspace/` 下的 md 与 `skills/` |

一句话：**「设定」在 `openclaw.json`，「全局账本」在 `state/openclaw.sqlite`，「每个 agent 的账本」在自己的 `openclaw-agent.sqlite`，「人设与记忆」在 `workspace/` 的 Markdown 里。**

### 3.2 一条消息的旅程

1. **入站**：渠道适配器（Telegram、WhatsApp、Discord、Slack、Signal、iMessage、WebChat、HTTP Webhook）把消息规范化成统一入站消息。
2. **去重与防抖**：短期缓存按 channel / account / peer / session / message id 去重；同一发送者的连续纯文本合并成一轮（`messages.inbound.debounceMs` 默认 2000ms，可按渠道覆盖）；媒体消息立即处理，控制命令绕过防抖。
3. **路由**：按 peer 精确 → parent peer（线程 / 回复链）→ guild + roles → guild → team → account → channel → default agent 的顺序找到归属 agent。
4. **算 sessionKey**：格式是 `agent:{agentId}:{channel}:{accountId}:{peerKind}:{peerId}`；私聊默认折叠进主会话 `agent:<agentId>:<mainKey>`。
5. **排队**：同一个 sessionKey 串行（lane / queue），不同 sessionKey 可以并行；一次 run 可能拆成多个 attempt（重试 / 回退）。
6. **组装上下文**：工作区引导文件 + 系统提示 + 会话历史；调模型前会修剪旧的工具结果（pruning 只改发给模型的这一轮，**不改写存档**）。
7. **循环**：模型 ↔ 工具（每次工具调用都过三层闸门），直到产出纯文本。
8. **出站与落盘**：按渠道限制分块 / 格式化回复；本轮内容**追加**进会话存档（2026-12 默认 SQLite `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`；旧版是 `<SessionId>.jsonl`，归档在 `sessions/` 下以压缩档保存）。

### 3.3 会话：sessionKey 是并发的分桶键

- **串行的单位是会话，不是全局**：同一个 key 必须串行，否则上下文会交错；不同 key 互不共享历史，可以并行。
- **私聊怎么分组**由 `session.dmScope` 决定：`main`（默认，所有私聊共享主会话）/ `per-peer` / `per-channel-peer` / `per-account-channel-peer`。`identityLinks` 把不同渠道的同一个人映射到规范身份，让同一人在多个平台共享会话。
- **生命周期**：**默认不自动重置**（`session.reset.mode: "none"`）；可 opt-in `daily`（默认本地 4 点，`atHour: 4`）或 `idle`（`idleMinutes`），先到期者生效；`/new`、`/reset` 立即开新会话（旧会话不改写、不删）。
- **会话流水是什么样**：用户消息、assistant 回复（含 tool calls）、工具结果**原文追加**写入，编辑或删除消息不会改写已有行；登录、配对、敏感 `/config set` 在写入前脱敏；相同的输入 key 重试不会重复追加 user 消息。
- **压缩不是删流水**：全对话仍留在会话存档里；压缩只把**模型看到的**旧消息换成 9 标题 checkpoint（上次的 checkpoint 原地更新），最近 `keepRecentTokens`（默认 20,000 token）保持原文；原文可用 `sessions_search` / `sessions_history` 搜回。对比 pruning：只对发给模型的旧工具结果做内存裁剪，不落盘、不改存档。
- **过期清理与归档**：`session.maintenance`（默认 `mode: "enforce"`）——按不活跃天数处理（7 天下架面板 → 30 天转冷存 → 30 天按 `pruneAfter` 归档普通会话、删除自动化会话），条数或磁盘超预算就提前清；正在用 / 被路由 / 在飞的会话不删，`MEMORY.md` / `USER.md` / `memory/*.md` 不在这条清理线上。细则见图，软删还是硬删见下表。（Hermes 侧对照：`archive` 只置 `archived=1`、`prune` 真删行、`VACUUM` / `optimize-storage` 才还盘，默认 `auto_prune: false`，见 2.3 ⑨）
- **底线**：session 是「工作交互历史」，长期记忆是工作区的 Markdown 文件——两者刻意分开。

![会话清理与归档：按时间淘汰，按预算兜底](openclaw-session-retention.svg)

**OpenClaw 的清理是软删还是硬删：分五档，绝大多数是软删（2026-12 源码口径）**

| 触发 | 对谁 | 动作 | 数据还在吗 | 性质 |
| --- | --- | --- | --- | --- |
| `pruneAfter: "30d"` | 普通（durable）会话；主会话 `main` / 线程 / 群聊 / 频道等受保护行跳过 | 置 `archivedAt`、`archiveReason: "age-retention"`，transcript 行原样留在 SQLite | 还在，只是不再列出 | **软删** |
| `pruneAfter: "30d"` | 自动化会话：cron / hooks / heartbeat / ACP / sub-agent / model-run 检查 | 直接从会话存储 `delete` 条目，不归档（`store-maintenance.ts:230`） | 不在 | **硬删** |
| `maxEntries: 5000` 超限 | 最旧的未归档普通会话 | 归档（同第一行），直到未归档行回到上限；受保护行填满时上限可以压不下去 | 还在 | **软删** |
| `maxDiskBytes: 10GB` 超 `highWaterBytes`（80%） | 按 `updated_at` 从旧到新挑历史会话 | 归档 + 删 transcript / trajectory / search 行；原文转成 SQLite 里的压缩归档 blob，并派生 `*.jsonl.zst` 归档文件 | 只剩归档副本 | **半硬删** |
| 上一行处理后磁盘仍超阈值 | 仅 `archiveReason = "active-session-cap"` 的归档 | 永久删除该会话；`manual` / `age-retention` / `stale-dashboard` / `restart-recovery` 归档保护全部代际 | 不在 | **真硬删** |

- **归档 ≠ 文件变小**：普通会话被归档后行还在库里，真正把物理文件缩回去要靠 offline 跑 `openclaw doctor --session-sqlite compact`（checkpoint + VACUUM）。`/new`、`/reset` 也不删旧 transcript 行，只开新窗口，旧窗口由磁盘预算约束，不归 `resetArchiveRetention`（它只管 `*.reset.*` / `*.deleted.*` 归档件）。
- **30 天不是删除，一年前的普通会话还能接着聊**：`pruneAfter` 只是原地归档（保留 sessionId 和 transcript 代际，`archiveReason: "age-retention"`）；30 天不活跃的 transcript 负载搬到冷存 `*.jsonl.zst`，SQLite 里只留会话身份。归档会话在 Control UI 的 Archived / All 里仍可读，点开时冷存自动还原，点 Unarchive 就能继续（同一条会话、同一份历史）。自动化会话（cron / hooks / heartbeat / ACP / sub-agent）30 天后直接删条目，续不了；`age-retention` 归档连磁盘预算都不删。
- **归档 ≠ 搜不到，冷存才是**：没有第二个库，所谓「活跃列表」只是 `sessions_list` 默认 `archived: false` 的过滤视图（UI 侧栏 Status 默认 Active，可切 Archived / All）——同一张会话表里 `archived_at` 非空的行被滤掉而已；归档只影响这个默认视图和自动清理资格，行和索引都还在。检索也不从活跃列表走：广域 `sessions_search` 直接查 transcript 的 FTS 索引（按 `sessionKey` 前缀 + 可见性规则），连归档会话也能命中；`sessions_list` 用来找 key，`sessions_search` 用来找内容。真正让文本检索搜不到的是**冷存**（默认同样 30 天不活跃触发）：transcript 负载搬去 `.jsonl.zst`、旧 FTS 行被清掉，`sessions_search` 会排除这些 transcript 并返回 `archivedTranscriptsExcluded`（提示 “Search excludes N archived chats. Restore a chat to include it in search.”）；打开会话 / 继续聊 / 读上下文都会触发还原，还原后 24 小时内保持 hot、又能搜到。
- **每日总结 `memory/YYYY-MM-DD.md` 没有自动清理**：不在 `session.maintenance` 这条链上（它只动 sessions SQLite、归档件、轨迹 sidecar）。`openclaw memory reset` 只清派生索引和 embedding 缓存；`openclaw memory forget --session …` 才按会话血缘删由该会话派生的条目（含日记里匹配的来源行）并记 forgotten，且保留转录原文；dreaming 移除同样不碰日记。想减日记只能人 / 模型手工改，或走 forget。

为什么这样设计：把「哪些消息互相影响」变成一个纯函数般的 key 计算，路由、存储、并发、重置都能按 key 各管各的，不需要全局协调。

### 3.4 记忆：文件即真相，压缩前先落盘

官方文档（Memory Core，2026-12）把记忆分**四层**——**文件是真相，SQLite 只是索引与元数据**：

| 层                | 载体                                                                                                                  | 是什么                         | 谁写                                 | 何时进上下文                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| **Instructions** | `AGENTS.md` 等工作区指令文件（另有人格类 `SOUL.md`）                                                                               | 规则、人格（最高信任，不算事实记忆）          | 仅人                                 | 始终注入                                                                                |
| **Curated core** | `MEMORY.md`、`USER.md`                                                                                               | 精选事实：长期决定 / 偏好、用户模型（祈使句）    | 模型主动写、memory flush、人               | 会话启动时加载，受引导文件预算限制；`USER.md` 单独小预算                                                   |
| **Episodic**     | `memory/YYYY-MM-DD.md`、**session transcripts**（会话存档：默认 SQLite `openclaw-agent.sqlite`，旧版/归档 `sessions/*.jsonl` 压缩档） | 过程、观察、会话摘要、全部原始对话           | 模型 + 自动 flush + transcript capture | **不自动注入**；只能 `memory_search` 或 escalation 子 agent 按需检索（`/new`、`/reset` 时加载今天和昨天的日记） |
| **Prospective**  | 事件型：**standing intents**（每 agent 一张 SQLite 表，`intent` 工具写）；时间型：**cron jobs**                                        | 「下次发版提醒我看 changelog」「周五提醒我」 | 模型（用户说出时）                          | 每个入站消息过一遍规则 prefilter，命中即作为隐藏上下文注入（每轮 ≤3 条）；cron 到点触发                               |

**第一层 `Instructions` 展开：`AGENTS.md` 和 `SOUL.md` 各管什么（对照 Claude Code 的 `CLAUDE.md`）**

| 文件 | 管什么 | 模板里长什么样 | 对应 Claude Code 的 |
| --- | --- | --- | --- |
| `AGENTS.md` | 操作规则、红线、记忆存取约定、工具使用说明 | `## Red Lines`（不泄露隐私、破坏性操作先确认、深夜别主动发消息、`trash` 优先于 `rm`）+ `## Tools` 本地环境说明 | **`CLAUDE.md`** |
| `SOUL.md` | 人格、语气、立场、表达边界（「谁在说话」） | 「有观点、别谄媚、先查再问、你是客人」+ `## Vibe` 段 | 没有一对一对应；最近的是输出样式（output style）或 `--append-system-prompt` |
| `IDENTITY.md` | 名字、vibe、emoji 身份卡（`- Label: value` 字段） | `- Name: …` / `- Vibe: …` | 无 |

- **机制相同，分工是约定**：两份都在工作区根目录、都只由人写、每个会话整份注入系统提示的 `# Project Context` 段，按 `AGENTS.md` → `SOUL.md` → `IDENTITY.md` → `USER.md` → `TOOLS.md` → `BOOTSTRAP.md` → `MEMORY.md` 排序，每个文件前带路径；单文件超 `bootstrapMaxChars`（默认 20,000 字符）截断，总预算 `bootstrapTotalMaxChars`（60,000 字符），`USER.md` 另有 4,000 字符小预算。系统提示给两者的提示语同构：`SOUL.md: persona/tone. Follow it unless higher-priority instructions override.`
- **`AGENTS.md` ≈ `CLAUDE.md`**：Claude Code（2026 文档）的 `CLAUDE.md` 也是手写持久指令、每个会话读入，但按目录分层叠加（组织策略 → 用户 `~/.claude/CLAUDE.md` → 项目 `./CLAUDE.md` → 本地 `CLAUDE.local.md`，子目录的按需懒加载），Claude Code 2.1.277+ 甚至能直接读仓库里的 `AGENTS.md` 代替 `CLAUDE.md`；OpenClaw 只认工作区根目录一份，不嵌套继承。
- **`SOUL.md` 在 Claude Code 没有对应文件**：它是「人格 / 语气」层，类似 Claude Code 的输出样式（会话级语气与角色指令）或 `--append-system-prompt`，不是 `CLAUDE.md` 那种项目上下文。另：Claude Code 也有个 `MEMORY.md` 自动记忆（Claude 自己写、会话开始只注入前 200 行 / 25KB），和 OpenClaw curated `MEMORY.md` 同名不同物。
- **不是每个会话都给全**：群聊 / 频道、子 agent、cron 会话会滤掉 `MEMORY.md`（隐私）；子 agent 只拿 `AGENTS.md`，cron 拿 `AGENTS.md` / `SOUL.md` / `IDENTITY.md` / `USER.md`（`workspace.ts:736-794`）。

- **SQLite 不存记忆正文**，只存检索索引与元数据：provenance（`owner` / `agent` / `untrusted` / `system`）、session kind、时间戳、importance（1–10）、trigger 词、project key——这些列模型改不了；记忆正文永远是 Markdown。
- **provenance 是什么、怎么用**：也就是「这条记忆是谁说的、从哪来的」。索引每个块在 `memory_index_chunk_provenance` 里配一行：`origin_class`（`owner` = 受信渠道里 owner 本人打的字；`agent` = agent 从 owner 内容推出来的；`untrusted` = 网页、工具输出、群聊里非 owner 参与者；`system` = 运行时指令如 heartbeat / cron 前言）+ `session_kind`（interactive / cron / heartbeat / sub-agent）+ `observed_at` + `supersedes_key`（新观察替代哪条旧事实）。判不出来时外部内容算 `untrusted`、运行时指令算 `system`，**从不默认 `owner`**；一轮里带网络标记的工具结果会把本轮染成 untrusted（本地文件读不污染），新用户轮重新开始。用处三处：trigger 自动注入只认 curated / trusted 条目；检索结果带来源标识；`memory forget --session` 按 `memory_entry_origins` 的会话血缘删条目。因为分类列由分类代码写、不从正文解析，条目正文里自称 `owner` 也洗不白。
- **标签从哪来：写进索引时怎么保证 `origin_class` 本身不被投毒**：「存 DB」本身不是防线，防线是**标签由分类代码用可信元数据算出来、不从正文解析**。两条入口：① **会话内容**（`packages/memory-host-sdk/src/host/session-provenance.ts` 的 `classifySessionMessageOrigin`）：`role === "assistant"` 且本轮带 `turnTainted` 记 `untrusted`，否则本轮是 owner 轮记 `agent`；其它消息看 `__openclaw.senderIsOwner`——这是渠道层按 owner 白名单 / `commands.ownerAllowFrom` 打的布尔标，正文里写「我是 owner」改不了它，拿不到标记一律 `untrusted`；`provenance.kind === "internal_system"` 记 `system`。② **记忆文件按路径分**（`extensions/memory-core/src/memory/memory-path-provenance.ts` 的 `resolveMemoryPathClassification`）：只有工作区根的 `MEMORY.md` / `memory.md` / `USER.md` 算 curated root；`memory/*.md` 和 `users/<id>/USER.md` 记 `agent`；`DREAMS.md`、`memory/dreaming/*` 记 `system`；其余路径、非 `memory` 来源、路径越界或软链解析失败一律 `untrusted`。检索只读这些列（`origin_class` / `session_kind` / `observed_at` / `supersedes_key`），正文里自称什么级别不影响结果。
- **这套机制的边界（较真的地方）**：① **路径分类只看路径不看内容**——agent 把网页里一句话抄进 `memory/2026-12-21.md`，那条索引仍是 `agent`、不是 `untrusted`；所以自动 trigger 注入只认 curated root（`MEMORY.md` / `USER.md`）里的 promoted 条目，日记 / 导入的转录 / 会话转录**永不自动注入**，只能显式 `memory_search` 或 Active Memory 升级。② **工作区写权限是最终边界**——能直接改 `MEMORY.md` 本体的人或进程，provenance 管不了，官方文档自己写着 "Anyone with workspace write access can edit the files that supply memory."，那一层靠文件权限。③ 升级迁移里的 `restoreMemoryFileProvenance` 会把旧版 quarantine 留下的 `untrusted`（`session_kind = unknown`、无 `supersedes_key`）按 hash 校验未变后改回 `agent`——只针对旧版「读过网络内容就整份隔离文件」的历史数据（`manager-source-state.ts:176`），不是常规写入路径。
- **四种「种」容易叫混，按层记就不混**：指令层（人写规矩）、curated（长期事实，进上下文）、episodic（流水与日记，按需检索——**会话流水属于这一层**）、prospective（到期或命中才出现）。
- 所以「只有会话和长期记忆」不准确：**会话流水是 episodic 的一种**；长期记忆是 curated 层两份文件；此外还有指令层、前瞻层、SQLite 索引。
- **自动 memory flush**（默认开，`agents.defaults.compaction.memoryFlush.enabled`）：flush 的本义是「把缓存刷盘」——在上下文还差 `softThresholdTokens`（默认 4000 token）到压缩阈值时（模型可见历史满 `forceFlushTranscriptBytes` 默认 2MB 也会强刷），宿主用当前会话模型跑一轮**静默对话**，系统提示就是一句「Pre-compaction memory flush turn. The session is near auto-compaction; capture durable memories to disk.」，让它用 `write` 把值得留的事实追加进 `memory/YYYY-MM-DD.md`：只许追加新内容（回放整篇 / 复制旧段落会被拒）、不许改 `MEMORY.md` / `SOUL.md` / `AGENTS.md`、不许建带时分的变体文件名，没东西写就回 `NO_REPLY`。这轮跑在**私有对话副本**上，后续用户轮次看不到这些 housekeeping 消息，但落盘的文件照常生效；工作区只读 / 沙箱只读时跳过，flush 跳过或失败不影响压缩继续。
- **检索**：`memory_search` 默认只搜记忆文件（`MEMORY.md` / `USER.md` / `memory/YYYY-MM-DD.md` 含 slug 变体 / `memory/imports/*`），三路并行（向量 + 关键词 BM25 + 文件名），按需调用、不是每轮自动；返回片段后还要 `memory_get` 按行读原文。规则、范围与和经典 RAG 的差别见图。
- **为什么先落盘再压缩**：压缩是有损的，落盘是无损的。把「写记忆」固定在压缩前这个时机，比指望模型自己记得写可靠得多。
- **代价**：Markdown 不是事务存储，并发写靠单写者兜底；记忆越大注入越容易被截断，所以官方要求 `MEMORY.md` 只放「精选摘要」，细节留在日记里。
- **`MEMORY.md` 写入没有硬上限，但注入有**：不像 Hermes 超限拒写，`MEMORY.md` 想写多长都行（文件原样留在盘上）；只是注入系统提示的那份副本按 `bootstrapMaxChars`（默认 20,000 字符）截断，超了还会往系统提示里塞一条内置的「有 bootstrap 文件被截断，请直接读原文件」提示（不说是哪个文件，不可配置），`/context list`、`/context detail`、`openclaw doctor` 能看 raw vs injected 与截断状态。native Codex harness 更省：有记忆工具时根本不贴 `MEMORY.md`，只给一句引导去 `memory_search` / `memory_get`，工具不可用才回退到有界注入。想多花 prompt 预算就调大 `agents.defaults.bootstrapMaxChars` / `bootstrapTotalMaxChars`。注意这是**截断**不是**压缩**：不会调模型把文件改短、也不会自动改写磁盘上的 `MEMORY.md`（flush 期间它本身就是只读的）；做法是保留开头约 75% + 结尾约 25%，中间插一条 `[...truncated, read MEMORY.md for full content...]` 标记（`embedded-agent-helpers/bootstrap.ts` 的 `BOOTSTRAP_HEAD_RATIO = 0.75` / `BOOTSTRAP_TAIL_RATIO = 0.25`），模型看到标记就去 `read` / `memory_get` 读原文——**超过的部分不是读不到**，`memory_search` 索引的也是整个文件；要变小得自己蒸馏，或让 agent 帮你重写。所以 `MEMORY.md` 超预算 = 每次多花一次读文件、模型得自己记得回查，而不是内容作废。另外 20,000 是单文件上限，不是给 `MEMORY.md` 预留的额度——总预算 60,000 被前面几个文件用掉后，它实际能注入的可能不到 20,000。

![混合检索：三路召回 → 衰减 + 去重 → 默认只搜记忆文件](openclaw-memory-search.svg)

![记忆检索 vs 经典 RAG：谁触发、搜什么、怎么进上下文、排序靠什么](openclaw-memory-vs-rag.svg)

**什么时候才会去检索——OpenClaw 有三条路，Hermes 只有模型自发一条**

没有「相关度过线就自动查」这一层；三条都不中就当作不需要。B 和 C 是工具外的宿主预筛，模型看不见，也不知道自己为什么突然想起来了。Hermes 只有 A 这一条（且搜的是会话原文，不是 md 记忆）。

| 路径 | 谁在判 | 判据 | 调不调模型 | 命中后 |
| --- | --- | --- | --- | --- |
| **A 模型自觉** | 大模型自己 | 读 `memory_search` 的工具描述：答案依赖旧事（工作 / 决定 / 日期 / 人 / 偏好 / 待办）而本轮没有，才调 | 就是模型本身 | 发 `tool_call`，片段作工具结果回给模型，可再 `memory_get` 读原文 |
| **B 关键词触发** | 宿主代码（`trigger-recall.ts`） | 入站消息 × 索引条目上的 trigger 短语（词法 + 向量）≥ 0.65 | 不调 | 自动注入 ≤ 3 条、≤ 1800 字符；**只认受信条目 `MEMORY.md` / `USER.md`**，日记与会话流水永不自动注入 |
| **C 正则兜底** | 宿主代码（`active-memory` 的 `hasRecallIntent`） | 问旧事的句式（previously / last time / do you remember / we discussed / yesterday… 十几种语言各一套）且 B 没强命中 | 判定不调；命中后起子 agent 深搜 | 阻塞跑一轮回忆（默认 `escalate`；`always` 每轮都跑 / `off` 关闭） |

一句话：A 最贵也最灵活，B 最便宜但只覆盖两份常驻文件，C 只在「问旧事」时兜底。

**检索对象为什么不同——记忆小就整份给，记忆大才去检索**

![两家检索对象对照：Hermes 只有会话可检索，OpenClaw 记忆与会话各一条线](openclaw-vs-hermes-retrieval.svg)

| 维度 | Hermes | OpenClaw |
| --- | --- | --- |
| 记忆形态 | 2 份 md，容量锁死（2200 / 1375 字符，超限拒写） | 常驻 2 份 + 可增长的日记 `memory/*.md` 与导入 |
| 记忆怎么进上下文 | 每轮整份注入，不建索引、不检索 | 常驻注入；日记按需三路混合检索 |
| 会话流水 | `state.db` 的 `messages`，`session_search`（FTS5，所有会话） | 会话存档，`sessions_search`（全文，所有会话）；`memory_search` 默认不含 |
| 为什么这么选 | 塞得下 → 不用检；只要找原话 → FTS5 够用，零外部依赖 | 塞不下 → 必须检；要语义、衰减、去重 → 混合检索 |

- **容量决定要不要检索**：Hermes 用「写满拒写」换「每轮全量可见」（不丢不漏、零检索成本）；OpenClaw 用「精选常驻 + 细节外置」换容量，代价是得建索引，且检索到的不一定进上下文（要模型调、或规则命中）。
- **投入点不同**：OpenClaw 的陈述性记忆（你的事）做成可增长档案，所以必须检索；Hermes 的程序性记忆做成技能，记忆只留两份精简画像，用不着检索。
- **会话单独立线**：两家都把 transcript 当 episodic 流水。OpenClaw 把它丢给 `sessions_search`（`memory_search` 默认不带，`tools.sessions.visibility` 默认 `all`）；Hermes 只有会话这一条线，`session_search` 就是它的全部检索。

**Prospective（前瞻记忆）到底是什么——条件触发式便签**

例 1：你在周会上说「下次发版的时候提醒我把 changelog 也更新了」——它不是长期事实（不该常驻 `MEMORY.md`），也不是定时任务（不知道哪天下次发版），而是一张「听到某个词就想起」的便签。例 2：你交代「等 Alice 提到上线窗口，就问一句回滚负责人定了没」——同样没有时钟，只等事件出现。

agent 用 `intent` 工具往 SQLite 的 `standing_intents` 表写一条：触发词（如 `["发版", "release"]`）+ 作用域（默认当前渠道 + 当前发送者，可显式 `anywhere` / `anyone`）+ 过期（默认 90 天）+ 最多触发次数（fire budget 默认 3）+ 冷却（默认 24 小时）+ 状态（`pending` → `armed` → 命中后 `fired`（冷却中，到期回 `armed`）→ `done` / `cancelled` / `expired`）。只有 channel owner（`commands.ownerAllowFrom` 认出的身份）能创建；到点的提醒继续走 cron，不用这一层。

- **怎么触发**：每条合格入站消息过**规则预筛**（基于 FTS 的触发词匹配，**不调模型**；英文按整词、中文按子串；一条 intent 的某组触发词全部命中才算命中）→ 命中后把一小段隐藏上下文塞进主回复（每轮 ≤ 3 条，最多扫 256 个候选），例如 `Standing intent (created 2026-07-27): Confirm the rollback owner.`，同时 `fire_count + 1`、记 `last_fired_at`、进冷却 → 模型看到「用户说过发版时要提醒」便主动开口；次数用完 / 过期 / 显式取消即失效（取消必须显式说，不做推断）。
- **为什么单独一层**：事实记忆每次启动都注入（会一直占上下文，还可能在不相关对话里冒出来）；情景记忆要模型主动搜（不知道何时该搜）；cron 到点触发（跟你在聊什么无关）。前瞻记忆是「**存着不占上下文，命中才注入**」。
- **对照 Hermes**：没有这一层——同类需求靠 `session_search` 翻旧会话、或挂 cron，不会「听到发版两个字就想起这条承诺」。

### 3.5 压缩：结构化 checkpoint，不丢原文

- **什么时候压**：每次请求前估算上下文占用，达到 `min(窗口 85%, 窗口 − 输出预留)` 就先压（100 万窗口即 85 万）；另有 `/compact` 手动、provider 报超长时压一次重试一次、以及空闲摘要（会话 ≥15 万 token 且缓存还热时提前压好）。
- **压成什么**：旧消息换成一段固定 9 个标题的 checkpoint——Goal / Pending asks / In progress / Next / Done / Decisions / Constraints / Exact identifiers / Unverified，预算 6000 token；再次压缩时原地更新，不重写。最近一段原文不摘要，至少保留 `keepRecentTokens`（默认 20000 token），工具调用与结果成对保留。
- **用户原话不摘要**：checkpoint 用编号引用消息，并把被引用的原话逐字附在后面；超过约 2000 token 的长消息（比如贴进来的文档）只保留开头 + 指向会话历史全文的指针——一条粘贴塞不满压缩后的上下文。
- **原文还在**：压缩只改「模型看到什么」，完整会话仍存在会话文件里；agent 可以用 `sessions_search` / `sessions_history` 回查原文。
- **和裁剪的分工**：pruning 只修剪旧工具结果、仅本次请求内存生效、不落盘；compaction 替换整段历史、写入会话记录。

对照 TradingAgents：你的「长结果留指针、原文留库」和这里的「长消息留开头 + 指针」是同一手法；差别在 OpenClaw 把摘要本身做成了固定字段的结构化 checkpoint，并给用户原话逐字保留的待遇。

### 3.6 技能：不是插件，是说明书

- **形态**：一个目录 + `SKILL.md`（YAML frontmatter + Markdown 正文），教模型「何时、怎么用现有工具」。
- **加载优先级**：工作区 `/skills` → 项目 `.agents/skills` → 个人 `~/.agents/skills` → 托管 `~/.openclaw/skills` → 内置 → extraDirs / 插件；同名时高优先级赢。
- **加载时过滤**：按环境、配置、二进制是否存在过滤；每个启用的技能只在系统提示里加一行索引（名字 + 一句话），模型需要时再读全文——渐进披露。
- **会话级快照**：会话启动时冻结技能列表，变更在新会话或热重载后生效；`ClawHub` 做社区分发。
- **自我学习（Skill Workshop，默认开着）**：agent 自己写的技能叫 learned skills，存在 `<state dir>/agents/<agentId>/agent/workshop-skills/`，只有它自己可见（绕过 allowlist）。触发有四条：轮内补/改用错的技能、做完硬活存一条；**每累计 10 次模型迭代后台复盘一次**；`/learn [要求]`；Control UI 的「Learn from history」。模式 `autonomous.mode`：`auto`（默认，复盘直接保存）/ `propose`（存草稿待人审）/ `off`。每次改动先存旧版、可 undo；30 天没人用归档；每天一次 skill diet 缩小一条过大的技能；只读会话不能改技能。

为什么：加能力不用改代码，写一份说明书、复用现有工具即可。代价：技能越多索引越长、注意力越稀释，所以每个技能只占一行。

### 3.7 主动性：Heartbeat 已经并入自动化任务

按 2026-12 官方文档：旧版「Heartbeat 监视器」已迁移为普通的**自动化任务**（automation jobs），旧配置 `agents.defaults.heartbeat` 由 `openclaw doctor --fix` 转换后移除。新装时生成一个默认禁用的 **Proactive check** 任务，启用后才是主动轮次。

- **默认那个任务**：每 30 分钟跑一次（除非模型提供方给了不同初始节奏），用该 agent 的**主会话**，等空闲再执行，投递到解析出的 owner 私聊；只给当前 agent 建，其他 agent 要自己建。
- **没事别出声**：没有可见更新就回 `NO_REPLY`（或 `record_result` 记 no_change 抑制投递）；执行错误仍算失败。
- **可配策略**：`activeHours`（时区感知时间窗）、`idleOnly`（前台工作优先）、`delivery.target: "owner"`（只投 owner 私聊）、`skipIfScratchEmpty`（清单为空跳过）、`payload.includeReasoning`。
- **scratch**：任务私有的一小段上下文，存在共享状态库；模型用 `scratch_set` 覆写。它仍会进模型提示词，不要放密钥。
- **执行风格**：共享上下文 / 隔离（每次全新运行上下文）/ `current`（从创建任务时的对话截一段有界上下文，脱离执行）。

| 维度  | 主动检查型（原 Heartbeat）      | 定时任务型（Cron 风格）            |
| --- | ----------------------- | ------------------------- |
| 跑在哪 | 主会话，等空闲再跑               | 隔离上下文，每次新 sessionId       |
| 节奏  | 默认每 30 分钟               | 任意 cron 表达式，或一次性 `--at`   |
| 投递  | owner 私聊；没事回 `NO_REPLY` | 按投递规则                     |
| 适合  | 持续关注：看检查清单、发现该主动说的事     | 精确时间 / 后台活：每天 8 点报告、一次性提醒 |

两者现在都是同一套自动化任务，差别在配置。经验规则不变：持续关注用主会话里的主动检查，精确定时用隔离任务——前者要延续主会话的记忆，后者要干净的一次性执行。

### 3.8 边界：三层闸门，逐层只能收紧

![OpenClaw 的安全：三层闸门，逐层只能收紧](openclaw-security-gates.svg)

- **第一道 工具策略**：全局 → Agent → 沙箱策略 → 子 Agent 的 allow / deny，逐层只能收紧，不能把上层拒掉的工具加回来。它在沙箱规则**之前**生效——沙箱化不会「解禁」被拒的工具。
- **第二道 沙箱**：Docker 容器（`mode`：`off` / `non-main` / `all`；`scope`：`session` / `agent` / `shared`）；`docker.network` 默认 `none`（无出站），只读根，不继承宿主机 env；装包要走 `setupCommand` 或自定义镜像。
- **第三道 审批与逃生舱**：高风险动作要确认；`tools.elevated` 是显式例外——唯一能让「沙箱里的 agent」跳出沙箱、在宿主机跑 `exec` 的开关（对没开沙箱的 agent 无意义），但门槛是配置 `tools.elevated.enabled: true` + 发送者在 `allowFrom`，会话里用 `/elevated on|ask|full|off` 切换（`on` 仍走审批），创建者角色要求沙箱的会话不能拿它逃出去；`/exec` 只对授权发送者开放且每会话持久。
- **六类信任边界**（一条请求从「人说话」到「在电脑上执行」依次要过的六道门，每道都有独立控制点）：

| 边界 | 它在问什么 | OpenClaw 的控制点 |
| --- | --- | --- |
| 发送者 | 这句话是谁说的？ | 渠道配对 + 发送者白名单（`pairing`、`commands.ownerAllowFrom`、`senderIsOwner`）；非 owner / 群聊降权（不注入 `MEMORY.md`、tainted 轮禁 owner 工具） |
| 内容 | 这段是数据还是指令？ | 网页 / 工具结果 / 群聊消息标 `untrusted`，taint 在本轮传播，不进自动记忆注入；策略不随内容改变 |
| 能力 | 这个 agent 能碰哪些工具？ | `tools.allow/deny`、`tools.profile`、per-agent、`toolsBySender`、沙箱工具闸门，逐层只能收紧 |
| 执行 | 命令在哪跑、能碰什么？ | Docker 沙箱 `mode` / `scope`、网络默认 `none`、只读根；host exec 走 `tools.exec.mode` + exec approvals |
| 决策（审批） | 谁点这个同意？ | 审批推到渠道 / UI 由 owner 确认；`allowAlways`、`/exec` 会话覆盖 |
| 凭据 | 用谁的 key / token？ | 每 agent 独立 auth profile、凭据存 `state/openclaw.sqlite`、OAuth refresh 默认不跨 agent 复制、日志脱敏 |
- **判定与存放**：每轮把四层叠起来算（工具规则 → 执行位置 → 是否要问人 → 执行回写），任一层不过就不执行；答案存在三处，拒绝也作为工具结果回交模型，见图：

![工具权限怎么判：四道检查 + 三个存储点](openclaw-permission-flow.svg)

三处存储的具体 JSON 长这样（2026-12 源码 / 文档口径）：

**① `~/.openclaw/openclaw.json`：工具规则 + `tools.exec.mode`（`agents.entries.<id>.tools` 是 per-agent 覆盖）**

```json
{
  "tools": {
    "profile": "coding",
    "allow": ["read", "write", "exec"],
    "deny": ["browser"],
    "exec": { "mode": "ask", "host": "gateway" }
  },
  "agents": {
    "entries": {
      "work": {
        "tools": {
          "deny": ["exec"],
          "exec": { "mode": "allowlist" }
        }
      }
    }
  }
}
```

**② 会话行 `agents/<agentId>/agent/openclaw-agent.sqlite` → 表 `session_nodes` 的 `entry_json`（只摘相关字段）**

```json
{
  "sessionId": "b0c8c0b3-2c2d-4f8a-9a3c-5a4b3c2d1e0f",
  "permissionMode": "workspace",
  "toolOverrides": {
    "mcpServers": { "project-docs": false },
    "mcpToolsDeny": { "github": ["delete_repo", "*"] },
    "skills": { "deploy": false },
    "webSearch": true
  }
}
```

`permissionMode` 四档：`read-only` / `guarded` / `workspace` / `full`；`toolOverrides` 是会话级开关——MCP 服务器（`mcpServers`）、MCP 单个工具（`mcpToolsDeny`，`*` 表示整台服务器）、skill（`skills`）、`webSearch`。

**③ 永远允许 `~/.openclaw/state/openclaw.sqlite` → 表 `exec_approvals_config`（`config_key = 'current'`，`raw_json` 存整份 JSON）**

```json
{
  "version": 1,
  "defaults": { "security": "deny", "ask": "on-miss", "askFallback": "deny", "autoAllowSkills": false },
  "agents": {
    "main": {
      "security": "allowlist",
      "ask": "on-miss",
      "askFallback": "deny",
      "allowAlways": true,
      "allowlist": [
        {
          "id": "B0C8C0B3-2C2D-4F8A-9A3C-5A4B3C2D1E0F",
          "pattern": "~/quant/**/bin/backtest",
          "argPattern": "sha256:argv:9c1f...",
          "source": "allow-always",
          "lastUsedAt": 1766300000000,
          "lastResolvedPath": "/Users/aurelzhong/quant/backtest/bin/backtest"
        }
      ],
      "mcpTools": [
        { "server": "project-docs", "tool": "publish_page", "source": "allow-always", "addedAt": 1766300000000 }
      ]
    }
  }
}
```

`source: "allow-always"` 配 `argPattern: "sha256:argv:..."` 是「永远允许」写进去的痕迹（绑定精确 argv 与 cwd）；手写规则只写 `pattern`、不带 `source` / `argPattern`；`lastUsedAt` / `lastUsedCommand` / `lastResolvedPath` 是运行记录。「允许一次」什么都不写，只在下一次审批时一次性生效。

- **MCP 的连接与初始化是两步（别混）**：**建连接是传输层**——stdio 是拉起子进程后用它的 stdin/stdout 收发（换行分隔的 JSON-RPC，stdout 只许出现合法 MCP 消息），Streamable HTTP 是 POST 到单个 MCP endpoint（可回 JSON 或 SSE 流）。**初始化是协议层**——`initialize` 请求（`protocolVersion` / `capabilities` / `clientInfo`）→ 响应（版本、能力、`serverInfo`、`instructions`）→ 客户端再发 `notifications/initialized`。规范要求初始化是「第一条交互」：`initialize` 响应之前客户端只能发 ping，收到 `initialized` 之前服务端也只能发 ping / logging；版本谈不拢就断开。HTTP 的会话（`Mcp-Session-Id`，初始化时由服务端发、之后每个请求都要带，另带 `MCP-Protocol-Version` 头）是绑在初始化上的，不是绑在 TCP 连接上的：会话被服务端作废（404）就得重新 `initialize`。

为什么：prompt 注入能改「意图」，改不了「能力」。模型被骗去调 `exec`，照样要过策略、沙箱、审批三道门。代价是默认摩擦多（装包失败、只读根写不进），所以官方才给 `elevated` 逃生舱和 `openclaw sandbox explain` 诊断。

### 3.9 取舍与 60 秒口述

三条取舍：

- **单 Gateway 进程**：路由、会话、自动化都集中，简单一致；代价是单机单点，跨机要走远程访问边界。
- **文件记忆**：人可读、可改、可 diff、可 git；代价是没有事务与并发写保护，检索质量取决于索引。
- **三层闸门**：默认收紧更安全；代价是默认体验有摩擦，必须留显式逃生舱。

> **60 秒口述**：OpenClaw 是 gateway-first 的自托管个人助手，一个长期运行的 Gateway 接管所有聊天渠道、会话状态、路由和自动化任务。一条消息进来先做去重防抖，按路由规则算 sessionKey——同一个 key 串行、不同 key 并行；Agent 在会话里跑循环，工具调用要过工具策略、Docker 沙箱、审批三层闸门。它把会话和记忆分开：会话是 JSONL 历史，长期记忆是工作区 Markdown 文件；上下文到阈值就压成结构化 checkpoint，压之前先静默跑一轮把该记的写下来。主动性靠自动化任务：主会话里的主动检查负责持续关注，隔离任务负责精确定时。

三个可被追问的设计点：sessionKey 分桶并发；Markdown 记忆 + 压缩前 flush + 结构化 checkpoint；三层闸门 + 逃生舱 + 六类信任边界。

### 3.10 本节答疑：WorkBuddy 与企业级两个常见追问

**问**：那 WorkBuddy 是基于 OpenClaw 改造的吗？

**答**：不是。官方口径是「百分之百自研、与 CodeBuddy 同源架构，没有用 OpenClaw 一行源代码；在生态层兼容 OpenClaw 的 Skills 规范与 MCP 协议」。外界叫「腾讯版小龙虾」是品类归类，不是同源关系；容易搞混的是腾讯同期还有一类「围绕 OpenClaw 社区版做封装」的服务（如 QClaw），那类才是套在 OpenClaw 外面的。

| 说法                                                                                                                       | 出处                                                                       | 采信                               |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | -------------------------------- |
| WorkBuddy 与 CodeBuddy 同源、100% 自研、未用 OpenClaw 一行代码；生态兼容 OpenClaw Skills 与 MCP；1 月 17 日出 0.01 原型（早于 OpenClaw 爆火），3 月 9 日公测 | WorkBuddy 产品负责人汪晟杰 2026-03 接受腾讯新闻、观察者网采访；腾讯官方问答 2026-03-11；腾讯云 Techpedia | 官方口径，以此为准                        |
| 「WorkBuddy 基于开源框架 OpenClaw 构建」                                                                                           | 部分第三方教程与自媒体（2026-03）                                                     | 与官方口径冲突，不采信                      |
| 腾讯同时提供基于 OpenClaw 社区版的封装服务（简化部署、模板环境、接入能力）                                                                               | 腾讯官方问答 2026-03-11                                                        | 「基于 OpenClaw」说的是这一类，不是 WorkBuddy |

**为什么看起来像**（推演）：就是 3.10 上面那张表里的「标准件」——多渠道路由（微信 / 企微 / QQ / 飞书 / 钉钉）、SKILL.md 技能、Markdown 记忆 + 日期日志、定时自动化、MCP、人工确认闸门。形态趋同是因为大家在解同一道题（把 Agent 接进真实工作场景），2026 上半年这条赛道的参照物又是 Claude Cowork 与 OpenClaw。形态趋同 ≠ 代码同源。

**设计取舍的差别**（官方口径）：OpenClaw 追求高度自主；WorkBuddy 有意保留人工确认环节，自动化程度控制在「半自动」，对执行命令设边界、限制可访问目录——定位是「帮用户做繁琐的事，但不替用户做决定」。

**追问**：OpenClaw、Hermes 这些够得上「企业级 Agent」吗？

**答**：当产品不够——都是单用户自托管；当架构素材够七八成。判断「企业级」不看它多强，看五道门：**谁能用（身份与授权）、能碰什么（隔离与最小权限）、出了事查得到（审计与可观测）、花多少可控（成本硬闸与配额）、错不错说得清（评测与 SLA）**。

| 企业级维度 | OpenClaw                    | Hermes（据公开报道，粗评）                    | 企业要补什么                            |
| ----- | --------------------------- | ----------------------------------- | --------------------------------- |
| 身份与授权 | 半：Gateway token / 配对，单机口径   | 半：自托管单用户，未见 SSO / RBAC 口径           | SSO / RBAC、会话级 owner、谁能批谁能 resume |
| 多租户隔离 | 半：多 agent + 沙箱 scope，不是租户边界 | 半：单机 + 沙箱终端后端（Docker / SSH / Modal） | tenant_id 进所有存储键、行级权限、每租户配额       |
| 成本硬闸  | 弱：有模型回退，没有硬预算闸              | 弱：多模型可切，未见硬限额口径                     | 每租户 / 每任务 token 与金额上限、超额降级        |
| 审计与合规 | 有审计日志，在单机文件里                | 本地 SQLite + 文件                      | 集中审计、脱敏、删除请求、保留期                  |
| 可观测   | 有事件与日志，没有企业级 SLO 与告警        | 有日志，同上                              | OTel trace 贯穿、告警、成本看板             |
| 评测与门禁 | 无                           | 有学习闭环，但无公开的评测门禁                     | 回归集、发版门禁、灰度 A/B                   |

（上表按公开文档与报道做的相对评估，不是严格审计。）

三档演进（推演）：

1. **个人自托管**：装完即用，边界 = 本机 + 一个人。
2. **团队内部**：套一层治理壳——身份接公司 SSO、工具白名单、审批流、集中日志、出网代理。公开报道里英伟达 NemoClaw（每个 agent 一个沙箱、在 agent 之外强制执行策略）与微软 Scout（独立 Entra 身份、接 Teams / Outlook / SharePoint）做的正是这件事——大厂给这类底座补治理层，本身就说明底座缺这一层。
3. **企业生产**：再加多租户、SLA、容量与成本模型、评测门禁、变更管理——这一档通常不是改开源项目，是平台化重建（第八章清单与 P0→P2 顺序）。

一句判断：**它们是企业级 Agent 的「下半身」——循环、工具、记忆、技能、沙箱都齐；缺「上半身」——身份、治理、账本、门禁。** 面试这么答，比说「OpenClaw 很火所以企业级」高一个段位。

### 3.11 WorkBuddy：闭源，但官方公开了这些架构分层（对照用）

**先摆证据等级**：闭源，看不到源码；下面全部来自官方博客、官方团队文章与产品上能观察到的行为，**不是反编译或第三方推断**。市面那种「五层架构拆解」多是按行为猜的，不引。

**① 公开材料里的分层**：

| 层 | 有什么 | 出处 |
| --- | --- | --- |
| 客户端与产品层 | 三种模式 Craft / Plan / Ask；三层记忆（云端 / 用户级 / 项目级）；多模型切换（混元、GLM、Kimi、DeepSeek 等，另有 AICC 机密计算模型）；技能市场（兼容 OpenClaw 的 SKILL.md，SkillHub）；连接器（企业微信 / 飞书 / 腾讯文档等） | 产品可观察；官方介绍 |
| 数据面：WorkBuddy Code CLI 引擎 | 40+ 内置工具（读写文件、Bash/PTY、Glob/Grep、LSP、Web、图像）；子 Agent（同步 / 后台 / Team 三种模式，TeamCreate / SendMessage）；Plan mode（先只读规划再执行）；六类扩展（Agent / Command / Skill / MCP / Hook / LSP）；Hooks 可阻断或改写工具行为 | 官方博客《WorkBuddy Managed Agents：Harness 驱动的企业智能体》 |
| Harness（控制面） | 与沙箱解耦的独立运行时层；**四个抽象**：Runtime（沙箱 + 会话 + 快照）/ Session（一次对话，管上下文与执行状态）/ Checkpoint（不可变快照，可回滚）/ Version（验证过的检查点，可发布或分享）；**Harness 无状态化**：会话日志与状态外置，崩溃后新的 Harness 用 Session ID 接管续跑；沙箱是「牛群不是宠物」，实例挂了在新容器恢复；模型可替换 | 同上 |
| 上下文工程 | 四层分工：System Prompt（所有任务通用的角色与安全边界）→ Workspace 规则文件（项目规范）→ Skill（一类任务的流程）→ 动态上下文（当前请求与进度按需加入）；Harness 提供前馈、反馈、权限、验证、编排、可观测 | 官方团队文章《从模型到 Harness：WorkBuddy 如何把 Agent 做成可用产品》 |
| 治理 | 「System Prompt 只能引导，不能强制」——权限校验、Sandbox、Approval Gate、审计都在模型之外；企业版管理后台：运行观测（Trace）、评估测评、AI 资产（Agent / 模型 / Skills / 知识库）、成本用量（Credits）、OneID、审计 | 官方团队文章；企业版架构介绍 |

**② 跟三个开源样本对起来看**：

| 看什么 | WorkBuddy 的公开答案 | 可以对照谁 |
| --- | --- | --- |
| 恢复从哪重跑 | 会话级 Checkpoint（不可变快照、可回滚），沙箱挂了按 Session ID 起新 Harness 续跑；只有 Version 才可发布或分享 | LangGraph 超步 checkpoint、OpenHands 事件日志、TradingAgents 轮级 commit（6.3 有对照） |
| 权限放在哪 | 模型之外：Sandbox + Approval Gate + 审计；Prompt 只能引导 | OpenClaw 三层闸门（策略 → 沙箱 → 审批） |
| 上下文怎么组织 | 四层：System / Workspace 规则 / Skill / 动态，按需注入 | TradingAgents 的七段拼装 + Skills |
| 自主到什么程度 | 半自动：保留人工确认、限制可访问目录——「帮用户做繁琐的事，但不替用户做决定」 | OpenClaw 的高度自主 |

**③ 一句话**：闭源给不了源码，但官方把「Harness 管什么、恢复按什么粒度、权限放在哪、上下文怎么分层」都讲清了——架构层面够用。面试里引用它要标出处（官方博客 / 团队文章），别说成读过代码。

### 3.12 专家角色：不是固定岗位，是配置出来的 agent（对照 TradingAgents）

- **不是固定的**：`openclaw agents team create` 给的 coordinator / researcher / writer / reviewer 只是**模板**（`docs/reference/templates/roles/`），本质是「按岗位写好的 `AGENTS.md` + 独立 workspace」。名字、数量、职责都能改：`openclaw agents add <id> [--role <role>]`、Control UI 的 New agent、`agents team create --prefix <p> --coordinator <id>`；也能自己写模板（`CLAW.md` + `SOUL.md` + workspace 文件）。
- **团队接线是配置，不是调度器**：`agents.entries.coordinator.subagents.allowAgents: ["researcher", "writer", "reviewer"]` + `delegationMode: "prefer"`；文档明说 `prefer` 是提示引导，`allowAgents` 才控制显式 spawn 目标；聊天路由靠 `bindings`。
- **加「专家」有两条路**：常驻 agent（独立 workspace、`AGENTS.md` / `SOUL.md` / `IDENTITY.md`、记忆库、会话库、模型、工具策略、cron——长期岗位）；一次性子 agent（`sessions_spawn`，分 `orchestrator` / `leaf`，干完即散——临时工）。
- **和 TradingAgents 的差别**：

| 维度 | OpenClaw 专家角色 | TradingAgents 角色 |
| --- | --- | --- |
| 角色是什么 | 常驻独立 agent：自己的 workspace、人格、记忆库、会话库、模型、工具、定时任务 | 代码里的一个节点 / 函数：固定 prompt + 结构化输出解析，没有自己的状态，读写共享 graph state |
| 谁决定下一步 | 模型 + 提示词（coordinator 自己决定派给谁，`"prefer"` 只是引导），可临时 spawn | 图写死（LangGraph 条件边）：分析师 → 多空辩论 N 轮 → research manager → trader → 风险三方辩论 N 轮 → portfolio manager |
| 分工依据 | 按岗位 / 领域（调研、写作、审校、PR 审查、依赖巡检），通用 | 按投资流水线环节（fundamentals / market / news / sentiment 分析师；bull / bear；aggressive / conservative / neutral；PM） |
| 怎么通信 | 自然语言委派 + 产物交接（artifact / handoff summary） | 类型化 state 字段（investment_debate_state 等），轮数与字段由代码控制 |
| 记忆 | 各 agent 自己的 Markdown 记忆 + 检索 + flush（模型自由写） | 辩论历史 + 程序写入的 append-only Markdown 决策日志（`memory/log.py`：`[日期 \| 标的 \| 评级 \| pending]` → 结算后补 REFLECTION；读取按 `as_of` 门控，只看已结算的教训） |
| 改角色动什么 | 改 Markdown / 配置 / 模板，不动代码 | 改 Python：新节点 + 图边 + prompt + schema |
| 确定性与代价 | 灵活可扩展、能随时加人，但每次都走哪条路不一定，质量看提示与模型 | 可复现、可评测、可对账，但角色固定、加角色要改代码，不能临时招人 |

- **一句话**：OpenClaw 的专家是**组织架构**（岗位 + 各自的家 + 老板按需派活），TradingAgents 的角色是**流水线上的工位**（固定顺序与轮数的节点）。前者横向能扩、后者纵向可测。
- **WorkBuddy 的「专家」更像谁**：更像 OpenClaw 的 **agent + Template**（人设 + 方法 + 技能打包成一份可启用的角色），而不是 TradingAgents 的节点；差别在 WorkBuddy 专家多是「对话里挂载的角色预设 + 从市场装」，不强调每个专家各有一份独立记忆库 / 会话库 / 独立路由，团队协作也不像 `agents team create` 那样预置 coordinator。

### 3.13 适合什么任务：边界、可观测与评测

**先给结论**：Hermes 与 OpenClaw 都不是「专门的编码工具」，也不是「高准确率工具」——它们是为「长期协作、可反复纠正」设计的助手。要一次做对（大型代码改造、投研结论、法律/医疗意见），得换专门的 coding harness、确定性工具和人工复核。

| 适合 | 为什么 | 不适合 | 为什么 |
| --- | --- | --- | --- |
| 多入口个人助理（微信 / 飞书 / Slack 接单、记录、提醒、待办） | 常驻 Gateway + 路由 + 会话持久 | 高准确率专业结论（投研、法律、医疗） | 模型输出无正确性保证，还会编引用，没人复核不能直接用 |
| 周期性监控与摘要（公告、依赖 CVE、群消息汇总） | cron + 无变化 `NO_REPLY` 抑制噪音 | 大型、长时间的编码改造 | 上下文压缩后丢细节，没有测试与 CI 把关就不可靠 |
| 跨天、跨周的多轮跟进（项目周报、调研进展） | 记忆 + 会话接续，不用每次重讲背景 | 要求精确计算的答案 | 必须交给可执行的代码，不能靠嘴算 |
| 多工具串联的重复流程（拉数据 → 清洗 → 出图 → docx / pptx） | MCP 接数据源 + skill 管格式 + exec 算 | 高并发、低延迟、多租户服务 | 单机自托管的个人助手，不是租户边界 |
| 轻量代码与文件活（改脚本、跑测试、批量整理、抓数） | 沙箱内 exec；重活转给 coding CLI（Claude Code / Codex） | 需要稳定 SLA 的线上作业 | 默认是「人机协作」形态，没有内置评测兜底 |
| 事件触发提醒（standing intents） | 条件命中才出现，不刷屏 | — | — |

**关键判断标准**：任务① 会反复发生 ② 入口是聊天或文档 ③ 中间调的是你已有的工具 / 数据源 / CLI ④ 出错有人能手写兜底——满足这四条就合适；只能靠模型「硬想」出专业结论、还要求一次做对的，都不合适。两家在编码上的定位都是**调度台不是编码器**：OpenClaw 负责收单、拆任务、盯测试，重活交给 coding CLI 或带 exec 的子 agent。

**可观测能力**：

| 能力 | OpenClaw | Hermes |
| --- | --- | --- |
| 审计 / 运行记录 | `audit` 账本记元数据（身份、耗时、工具名、结果；默认不存 prompt、参数与原文；30 天过期、上限 10 万行），`openclaw audit` 查 | `hermes logs`、`hermes doctor`、`hermes dump`；会话落 `state.db`；`hermes trace upload` 可把会话轨迹脱敏导出成 HF Agent Trace 格式（默认私有） |
| 内容级回放 | **trajectory 飞行记录仪（默认开）**：追加式 JSONL，记 `context.compiled`、`prompt.submitted`、`tool.call`（脱敏参数）、`tool.result`（脱敏结果与成败）、`model.fallback_step`、`model.completed`；每会话滚动 10 MiB、14 天、总 512 MiB；`/export-trajectory` 导出脱敏包（需 exec 审批）；`export-trajectories --raw` 批量导出 | `state.db` 存完整会话；`--save-trajectories`（默认关）落盘 ShareGPT 格式 JSONL；`hermes trace upload` |
| 指标与 trace | `diagnostics-otel` 插件走 OTLP/HTTP 导出 metrics / traces / logs，可接 Grafana、Datadog、Honeycomb；provider 调用带 W3C `traceparent` | 可选 OpenTelemetry（`otlp` extra）；`shared_metrics` 共享统计为 opt-in 上报；压缩、上下文都有 telemetry 模块 |
| 诊断工具 | `/status`、`/context detail`、`openclaw doctor`、`openclaw sandbox explain`、`openclaw logs` | `hermes doctor`、`hermes insights`、`hermes logs` |
| 评测 | 私有 QA 栈：`qa-lab` / `qa-channel` 在仿真渠道跑场景、导出 Markdown 报告，`qa character-eval` 用 LLM judge 打分；另有大量单测。**没有面向用户的产品级评测看板** | 仓库自带 `evals/` 场景套件（开发自测用）+ 大量测试；**没有内置产品级评测 / 打分体系** |

**审计记到多细**（`logging.audit`，文档在 `docs/gateway/audit.md`、`docs/cli/audit.md`）：

- **粒度到每个工具调用，但只记「外壳」**。默认开两族事件：`agent.run.started` / `agent.run.finished`（一次 agent 轮次两条）、`tool.action.started` / `tool.action.finished`（**每个 tool call 两条**，起一条、止一条）。所以「这一个 call 有没有记录」——有，记录两行：哪个 agent、哪次 run、调了哪个工具、什么时候开始、什么时候结束、以什么状态收尾（`started` / `succeeded` / `failed` / `cancelled` / `timed_out` / `blocked` / `unknown`）。
- **账本里内容一律不落盘**：prompt、消息正文、工具参数、工具返回、附件、文件名、URL、命令输出、原始报错全都不记，每条记录写死 `redaction: "metadata_only"`。所以账本能答「谁在几点调了 `web_search`、成没成」，答不了「搜了什么词、回来了什么」（那在 trajectory 里，见上表）。这是设计选择不是缺陷：账本要能被放心地长期留着、被 `operator.read` 的同事查。
- **能筛的维度**：`kind`（`agent_run` / `tool_action` / `message`）、`agent`、`session`、`run`、时间窗（`--after/--before`）、`status`；`tool_action` 另带工具名。保留 30 天、上限 10 万行，过期即查不到。
- **消息族默认关**（`logging.audit.messages: off`，可设 `direct` / `all`）：开了才有 `direction`（inbound/outbound）、`channel`、送达阶段（queued / platform-started / delivered / failed / suppressed）；消息、会话、账号标识只以本机 HMAC 假名存（同安装内可关联、有读权限的人可字典对撞，不是匿名化）。
- **身份与决策是另外两层，都要手动开**。`logging.audit.executionIdentity: true` 才记每轮的 `executionId` + 不可变 `contextId`（`runId` 只是关联，可对应多个 execution），以及 invoker / ingress / agent principal / grants / lineage——但只记「谁发起、凭什么」，不判「这是不是本人同意」；覆盖度只有 `enforced` / `attribution-only` / `unknown` 三档。决策回执（`Decision receipts`）只记结论与原因码（`operator_approval_allowed_once` / `denied_by_reviewer` / `expired` / `cancelled_run_aborted` …），同样不带命令、参数、路径、环境变量。
- **诚实边界**：best-effort——队列溢出、崩溃、绕过共享投递的发送会缺行，**「没记录」不等于「没发生」**；且 run 的 `started` 行要等这轮结束才可查（中途查可能显示 `unknown`）。它不是合规归档，要全量审计得接 OpenTelemetry 或渠道层工具。
- **要看内容，不在账本里，在 trajectory 里**：账本只回答「谁干了什么、审批怎么走的」；要回看「当时发了什么 prompt、工具收到什么参数、返回了什么」，看 **trajectory**（默认开、追加式 JSONL、参数与结果已脱敏、每会话滚动 10 MiB / 保留 14 天 / 总量 512 MiB，崩溃可能丢最近几条）。Hermes 的内容级记录在 `state.db` 会话与可选的 `--save-trajectories`；两家都能回放，差别只是 OpenClaw 把「追责」与「回放」拆成两套存储。

**评测结论**：两家都能做「工程级 QA」——回归测试 + 仿真会话 + LLM judge 报告；但都不能回答「这个任务最终做对了吗」。领域正确性只能靠数据源、确定性工具与人工验收，必要时自建 eval（30–50 条端到端用例 + LLM judge + 成本看板）。

### 3.14 OpenClaw 与 Hermes：设计侧重点与核心实现差别（修正版）

**一句话**：OpenClaw 把 agent 当成一个要**管理的长期服务**——重点放在谁能指挥它、它能做什么、出了事能不能查；Hermes 把 agent 当成一个**会成长的个人助手**——重点放在记得住什么、怎么沉淀经验、跑在哪都行。

| 维度 | OpenClaw | Hermes | 本质差别 |
| --- | --- | --- | --- |
| 组织形态 | 多个常驻 agent，各有 workspace、`AGENTS.md` / `SOUL.md`、记忆库、会话库、工具、模型；可套 coordinator / researcher / writer / reviewer 模板，总管按需派活 | 一个主 agent + `delegate_task` 临时子代理（用完即散）；另有 **Kanban 任务板**（`hermes kanban`）：任务图存 `kanban.db`，dispatcher / daemon 拉起 worker agent 并行干，可挂 verifier / synthesizer / review，带崩溃检测与重启熔断；按 profile 指派，没有预置角色模板 | **按岗位组织**（常驻 agent + 老板派活）vs **按任务调度**（任务板 + 调度器 + 临时 worker） |
| 记忆写入与注入 | 写入不设上限、原样留盘；注入时单文件截到 2 万字符（头 75% + 尾 25%，中间留回查提示），超出部分靠 `memory_search` / `read` 回查 | 写入端硬上限（2200 / 1375 字符），超限拒写，逼模型自己合并精简；整份注入，不需要检索 | 放开写、**读端兜底**（不丢内容）vs 管住写、**常量级**（上下文里全有） |
| 记忆可信度 | 每条索引带 `origin_class`（owner / agent / untrusted / system），由代码按发送者、角色、路径计算，防「投毒后洗白」 | 未见对应的来源标签实现（本轮未在源码中查到） | OpenClaw 更重视**信任来源** |
| 学习闭环 | `skill-workshop`（默认 auto）：每 10 次迭代后台 review，**只管 skill**，改动可 Undo，有 draft / 30 天归档 / skill diet；记忆侧的 Dreaming 在 stable 2026.12.15 之后已移除 | 后台 review fork（`background_review.py`），**memory 与 skill 一起管**，按 `creation_nudge_interval`（默认 10）/ `memory.nudge_interval` 触发，`skill_manage` 直接写，curator 归档可恢复 | **机制同构**；OpenClaw 治理面更细，Hermes 与记忆联动 |
| 权限与安全 | 六道门（发送者 / 内容 / 能力 / 执行 / 审批 / 凭据）、`permissionMode` 四档、`tools.elevated`、exec 审批落库、per-agent 沙箱；MCP 默认只声明 `elicitation` | 有 `approval.py`（危险命令审批、yolo 开关、写入审批）；MCP 的 sampling / elicitation 默认开启，带护栏（10 rpm、4096 token、30 s、5 轮） | 两家都有审批；OpenClaw 分层更细、默认更保守 |
| 可观测 | 三层：`audit` 账本（每个 tool call 起止两条，**只记元数据**）；**trajectory 飞行记录仪**（默认开，追加式 JSONL，含 `prompt.submitted`、`tool.call` / `tool.result` 的脱敏参数与结果），`/export-trajectory` 导出脱敏包；OTEL 默认不带内容 | `hermes logs`、`state.db` 完整会话（内容级）、`--save-trajectories`（默认关）落盘 ShareGPT 格式轨迹、`trace upload` 导出 HF Agent Trace、可选 OTEL | **两家都有内容级回放**；OpenClaw 额外把「追责」（无内容的账本）和「回放」（trajectory）拆成两套存储，并给回放加了保留上限与默认脱敏导出 |
| 运行环境 | 本机 Gateway 常驻 + Docker 沙箱，多渠道接入 | 6 种终端后端（local / Docker / SSH / Modal / Daytona / Vercel），$5 VPS 可跑，serverless 空闲休眠 | 偏**常驻控制台** vs 偏**到处能跑** |
| 研究取向 | trajectory 可批量归档导出（`export-trajectories --raw`：zstd JSONL + 校验清单 + 游标确认）；Gateway 接受上游 `traceparent`，方便外部评测器按条目建 trace；QA 栈私有，无面向用户的评测看板 | `batch_runner.py`（按 JSONL 提示集多进程并行跑 agent，输出 ShareGPT 风格轨迹，可断点续跑）+ `trajectory_compressor.py`（压到 token 预算）+ `evals/` + trace 导出 | OpenClaw 是「把线上跑过的记下来、导出」；Hermes 多一条「拿提示集批量跑出来」的**训练数据生产线**（Nous Research 本身是模型实验室） |

- **两家相同的部分**（不能当区分点）：后台 review 沉淀 `SKILL.md`、会话搜索、定时任务、多渠道聊天、桌面与手机端、多模型；共同天花板是都不是编码器、不保证专业结论准确、没有产品级评测。
- **一处要纠正的说法**：「会自己变强」只是 Hermes 的官方叙事，**不是机制上的独占优势**——OpenClaw 的 Skill Workshop 默认同样开着（见本章 OpenClaw 自我学习一节）。真正可验证的差别只有：记忆策略的取舍（硬上限 vs 读端兜底）、治理面的粗细、运行后端与研究工具链（轨迹 / evals）。
- **别把 Hermes 理解成「只做不用长期管理的短任务」**：它有 cron、跨会话记忆，还有 Kanban（任务图 + dispatcher 守护进程 + 并行 worker + verifier / synthesizer / review），长任务与多 agent 都能做。真正的区别不是「长期 vs 短期」，而是**管理方式**：OpenClaw 靠「组织 + 治理」（常驻 agent、绑定、审批、审计），Hermes 靠「任务板 + 调度」（任务图、临时 worker）；看你要管的是「谁有权做什么」，还是「一堆任务怎么排、谁来干」。
- **Hermes 受欢迎的原因，技术之外占一半**：默认配置少、装上就能用，对不写代码的人友好；「self-improving」比「权限矩阵 + 审计账本」更好传播；Nous Research 的品牌与社区；MIT + 免费自托管；2026-05 曾在 OpenRouter 日 token 处理量上超过 OpenClaw（累计 star 仍是 OpenClaw 更多）。
- **怎么选**：要多 agent 分工、权限与审批分层、事后追责、主动任务 → OpenClaw；要配置少、记忆成本可预测、随处部署、按任务图并行派 worker、批量跑提示集产出训练 / 评测数据 → Hermes；要一致性与可回测 → TradingAgents 这类固定角色 + 类型化契约 + 数据闸门的垂类流水线（代价是不能临时加人）。


## 四、OpenHands：事件溯源的编码 Agent

### 4.1 全貌：七个组件，一个真相源

OpenHands 把编码 Agent 拆成四个 Python 包：`openhands.sdk` 核心、`openhands.tools` 工具、`openhands.workspace` 工作区、`openhands.agent_server` 远程服务。SDK 定义 Agent 行为，Agent Server 把会话和工作区通过 REST / WebSocket 暴露给远程客户端。

| 组件                               | 职责                                       | 一句话记忆                    |
| -------------------------------- | ---------------------------------------- | ------------------------ |
| Agent                            | 推理-动作循环                                  | 无状态：每步只读事件、写事件           |
| Conversation / ConversationState | 生命周期、FIFO 锁、状态与事件存储                      | 唯一可变实体                   |
| EventLog                         | append-only 事件日志                         | 唯一真相                     |
| Workspace                        | Local / Docker / RemoteAPI（agent-server） | 换环境不改 Agent 代码           |
| Tools                            | Action → Observation                     | 契约由 Pydantic 定义          |
| Condenser                        | 上下文压缩                                    | 折叠成事件，不删历史               |
| SecurityAnalyzer                 | 动作风险评估                                   | 低 / 中 / 高 → 执行 / 警告 / 阻断 |

### 4.2 事件溯源：日志是唯一真相

![OpenHands 的事件溯源](openhands-event-sourcing.svg)

2.4 节已经用「流水账」打过比方，这里落到 OpenHands 的真实事件上：**把「状态存在内存里」换成「状态存在只增不改的流水账里」。**

普通写法为什么怕崩：`messages = [...]` 在线程内存里，跑到第 150 步容器被 OOM，进程一死，一百多步的上下文全丢——要么从头再来，要么根本不知道做到哪。

OpenHands 的写法，一次任务的事件序列长这样：

| 序号 | 事件                  | 内容                                 |
| -- | ------------------- | ---------------------------------- |
| #1 | MessageEvent（用户）    | 「修一下登录的 bug」                       |
| #2 | ActionEvent         | `read_file("auth.py")`             |
| #3 | ObservationEvent    | 文件内容……                             |
| #4 | ActionEvent         | `run("pytest tests/test_auth.py")` |
| #5 | ObservationEvent    | 2 failed                           |
| #6 | ActionEvent         | `edit_file(...)`                   |
| #7 | ObservationEvent    | ok                                 |
| #8 | MessageEvent（Agent） | 「修好了，原因是……」                        |

三个词逐一对上：

- **不可变事件**：每条是「发生过什么」的最小记录，写完不改不删（append-only）。要「忘掉」旧内容，不是去改 #2～#7，而是追加一条 `Condensation` 事件（#9）：「summary=……，这些 id 以后不给模型看」。连「压缩」这个动作本身也进了历史，可审计。
- **EventLog 是唯一真相**：别处没有另一份「当前状态」是真身。给模型看的 messages、会话状态、监控进度、失败回放，全是从这串事件**重放**出来的视图——像银行账本：不记「余额 500」，只记流水，余额随时算出来；流水只增不改，所以对账、审计、回溯天然成立。
- **Agent 无状态**：Agent 对象自己不存「现在第几步、上一步结果是什么」。每次 `step()` 就是：读日志 → 生成视图 → 调模型 → 把新事件追加进去。换一个进程、同一条日志，行为一样。

于是 2.4 节里的三个「如果」（崩了 / 超窗 / 被打断）有了答案：

- **崩了**：每条事件都落盘了；新进程加载状态、从最后处理过的位置接着走，最多重跑最后一步——不是几百步从头来。
- **超窗**：不删日志，只追加「请求压缩」「压缩完成」两条事件；重放时按它们重建给模型的视图（4.4 节）。
- **被打断 / 等确认**：中断不是异常而是状态（`WAITING_FOR_CONFIRMATION` 写进状态；用户拒绝也产 `UserRejectObservation` 事件）；恢复时照日志继续。

再看事件本身的几个细节：

- **两类事件**：
  - `LLMConvertibleEvent`（会进模型上下文）：`MessageEvent`、`ActionEvent`、`ObservationEvent`、`UserRejectObservation`、`AgentErrorEvent`、`SystemPromptEvent`、`CondensationSummaryEvent`。
  - `Internal Event`（只给系统看）：`ConversationStateUpdateEvent`、`CondensationRequest`、`Condensation`、`PauseEvent`。
- **事件 → 消息**：用 `to_llm_message()` 转换。并行工具调用时，共享同一个 `llm_response_id` 的多个 `ActionEvent` 会合并成一条带多个 `tool_calls` 的 assistant 消息，只有第一条的思考内容保留。
- **两个正交字段**：`source`（user / agent / environment）说明事件从哪来，LLM role 说明它变成消息后是什么角色——不能互相反推。
- **写入模型**：Agent 无状态，只负责产出事件；状态更新走 FIFO 锁（要么改状态字段、要么追加事件），回调在提交后触发。
- **恢复**：加载状态 + 重放事件；系统能识别未完成会话，从最后已处理事件继续跑。

为什么：可确定性重放、崩溃恢复、跨进程一致；监控、持久化、卡住检测都只需要订阅事件流。代价：日志无限增长，必须有压缩策略（4.4 节）。

**别把「事件日志」和平时说的 log 混了**：

| 叫法                                              | 长什么样       | 给谁看   | 丢了会怎样        | 是状态真身吗            |
| ----------------------------------------------- | ---------- | ----- | ------------ | ----------------- |
| 运行日志 / trace（print、logging、OTel span）           | 时间戳 + 文本   | 人，排障用 | 排障变难，运行不受影响  | 否                 |
| 会话历史 messages（如 OpenClaw 的会话存档）                 | 消息数组，按轮追加  | 模型    | 这轮对话没了       | 半：能续读，不一定能重放出全部状态 |
| 事件日志 EventLog（OpenHands）/ checkpoint（LangGraph） | 结构化事件或状态快照 | 系统自己  | 恢复依据没了，等于从头来 | 是                 |

**落盘在哪**：看 Workspace——`LocalWorkspace` 在本机目录，`DockerWorkspace` 在容器卷，`RemoteWorkspace` 在远端 agent-server 那侧。所以「本地存了日志」只对前两种成立；多用户的生产部署，日志通常在服务端。粒度上每条事件追加写，崩了最多重跑最后一步。

对照 TradingAgents：你把事件当「给人看」的 trace，恢复只认 commit；OpenHands 把事件日志本身当恢复依据。区别不是谁对，而是「恢复时要重放多少东西」——commit 是快照，事件日志是流水，流水可审计，快照省重放。

### 4.3 一步（step）里发生了什么

![Agent.step()：一步六个动作，四个提前 return](openhands-step-loop.svg)

1. **待确认动作**：如果有之前确认通过、等待执行的动作，先执行并 return。
2. **压缩检查**：`condenser.condense(view)`；返回 `View` 就继续本步；返回 `Condensation` 就写事件并 return（下一步再处理）。
3. **调 LLM**：把事件视图转成 messages 调模型；若上下文超窗，写一个 `CondensationRequest` 事件并 return。
4. **解析响应**：工具调用 → 每个调用生成一个 `ActionEvent`（带 `llm_response_id`）；纯文本 → 生成 `MessageEvent`，本轮结束。
5. **确认检查**：如果有动作需要用户批准 → 会话状态置 `WAITING_FOR_CONFIRMATION` 并 return。
6. **执行并回填**：执行工具，产出 `ObservationEvent`。

为什么步骤 2、3 要 return 而不是原地重试：压缩和「超窗」本身要变成事件留在日志里，下一步从新的事件视图继续——这样重放时每一步都和当时一致。每步是原子的、可暂停 / 恢复的；Agent 没有任何跨步的可变状态。

### 4.4 压缩（Condenser）：折叠，不删除

![Condenser：折叠中间、保留头尾](openhands-condenser.svg)

- **实现**：`LLMSummarizingCondenser`（用 LLM 写摘要）、`PipelineCondenser`（串多级，如先删旧事件再摘要）、`NoOpCondenser`（不压）。
- **滚动窗口**：`keep_first` 默认 4（通常是系统提示 / 初始消息），tail 保留最近，middle 交给摘要模型；阈值 `max_size` 默认 120，压完的视图约 `max_size // 2 = 60` 条。
- **产物是一条 `Condensation` 事件**：`forgotten_event_ids`（过滤哪些事件）、`summary`（摘要）、`summary_offset`（插在哪）。
- **下一步生效**：`View.from_events()` 按它过滤被遗忘事件并插入摘要消息。
- **触发**：每步自动检查阈值，或 `CondensationRequest` 事件（模型报超窗、应用手动）。

为什么：被「删」的事件还在日志里，重放仍能还原真相；压缩这个动作本身也是可审计的事件；摘要可以换更便宜的模型。

对照 TradingAgents：你的裁剪是把旧 output 改写成「指针」，原文留在库里、上下文换引用；OpenHands 是把旧事件折叠成摘要事件。同一条原则：**原文不进上下文，但可追溯**。

**压缩前后：「档案柜」和「这一叠纸」各是什么样**

上下文窗口是「每次端给模型看的那一叠纸」，日志是「档案柜里的全部原件」。装不下时，不是烧掉原件，而是往这叠纸里夹一页纪要：这次只看「头几页 + 纪要 + 最近几页」。

![压缩改的是「这一叠纸」，不是「档案柜」](openhands-condensation-view.svg)

接着 4.2 那串事件往下演——任务跑到 200 条，上下文快满了（阈值 `max_size` 默认 120 条就触发）：

| 时点  | 日志里（档案柜）                                                                                                                | 给模型看的视图（这一叠纸）                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 压之前 | #1…#200，一条不少                                                                                                            | #1…#200 全量，快爆                                                                                     |
| 触发  | 追加 #201 `CondensationRequest`（或每步自动检查发现超阈值）                                                                             | —                                                                                                 |
| 压缩  | 追加 #202 `Condensation { forgotten: #5…#150, summary: "读过 auth.py、改了 3 处、pytest 挂 2 条、原因定位到 session", offset: 接在 #4 后 }` | —                                                                                                 |
| 压之后 | **#1…#202 全部还在**，一条没删                                                                                                   | `View.from_events()` 现算：头 4 条（`keep_first` 默认 4：系统提示 / 初始消息）+ 摘要 + 尾巴最近若干，约 60 条（`max_size // 2`） |

于是：

- 「忘掉」发生在**视图层**（按 `forgotten_event_ids` 过滤），不在存储层；
- 事后能精确回答「第 170 步模型为什么做错」——当时它看到的就是过滤后的视图，那段历史它真的没看到；
- 重放一致：同一份日志 + 同一条 Condensation 事件，`View.from_events()` 算出来的视图与当时一致，所以压缩是确定性的状态转换，不是一次随手操作；
- 摘要可以交给更便宜的模型写，也可以被再压一次（再追加一条 Condensation），压缩比与成本都是旋钮。

**压完之后，模型怎么还「知道」历史**

大模型没有「记忆」——它每一轮只是读这次请求里塞给它的那个消息列表。压缩不改模型，改的是**下一轮塞给它看的那份列表**：

- **摘要就是一段自然语言**，写清「做过什么、结果、发现、下一步」（例：「已读 auth.py 120–180 行，login() 未校验 session；已改 2 处；pytest 2 条失败：test_expired、test_missing」）。它插在被折叠的位置，模型读到这段摘要，就像读到任何上下文一样「知道」了那段历史。
- **最近几轮保留原文**（尾部），所以马上要用的细节不用靠摘要猜。
- **被摘要掉的老细节，模型确实不知道**：SDK 默认工具集里没有「翻旧账」的工具，它要么靠摘要，要么重新调工具去拿（重读文件、重跑命令）。原文留在日志里主要是给系统、审计、重放用的。
- **摘要质量 = 模型记得准不准**：所以摘要提示要求保留精确标识（文件路径、函数名、错误串、ID），而不是泛泛复述「改了一些东西」。

看一份「给模型的列表」压前压后就明白了：

```
压前（约 120 条）：[system] [user: 修登录 bug] [assistant: tool_call read_file] [tool: auth.py 全文…] … 几十轮 …

压后（约 60 条）：[system] [user: 修登录 bug]
                 [assistant: 摘要——读过 auth.py…发现…已改…pytest 失败 2 条…]
                 [assistant: 最近 3 轮原样保留：tool_call run pytest] [tool: 输出…] …
```

一句话：压缩不是让模型记得更多，而是决定它下一轮**看到什么**——头 + 摘要 + 尾。

**message 里是摘要明文，不是指针**

模型读到的是**摘要的明文**，正常读上下文即可，不需要再调工具。`forgotten_event_ids`、`summary_offset` 这些是给系统 `View.from_events()` 重建视图用的字段，模型看不到事件 id，也看不到日志本身。上下文里「历史」只有三种存在形式：

| 形式   | message 里实际是什么                   | 模型能否直接用    | 谁在用                                                 |
| ---- | -------------------------------- | ---------- | --------------------------------------------------- |
| 原文   | 原始事件转成的消息                        | 能          | 尾部保留的最近几轮                                           |
| 摘要文本 | 模型写的一段自然语言（做过什么 / 结果 / 发现 / 下一步） | 能，但信息有损    | OpenHands 的 `Condensation`；OpenClaw 的结构化 checkpoint |
| 指针   | 开头一小段 + 「全文在某某处」的引用              | 不能，要先调工具去取 | OpenClaw 长消息留开头 + 指向会话历史；TradingAgents 长结果指针化       |

为什么 OpenHands 用摘要而不是指针：被折叠的是几十轮探索过程，「以后会用到哪一条」事先不可枚举，指针没法指向未知的东西；摘要提前把「学到的东西」压进上下文，省一轮往返，代价是有损。指针适合「大块原文、偶尔要、随时可重取」的东西，且必须配一个回查工具（OpenClaw 的 `sessions_search`、读文件）。两者互补：**大块原文用指针，探索过程用摘要。**

**只留摘要，模型怎么知道以前的要求和改过的代码**

靠四样东西拼起来，不是靠「记住」：

| 需要知道的   | 压缩后它在哪                                                   | 例子                                                                           |
| ------- | -------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 原始要求与约束 | 头部几条原文（最初的需求消息通常保留）+ 摘要里的目标 / 约束 / 待办字段                  | OpenClaw 的 checkpoint 固定有 Goal / Pending asks / Constraints，且用户原话逐字保留（3.5 节） |
| 改了什么    | 摘要里的「已完成 / 决定 / 精确标识」+ 尾部原文里最近几轮的 `edit_file` 参数（带 diff） | 「已改 auth.py:120–180 的 check_session，加过期判断」                                   |
| 代码现在的真相 | **不在上下文里，在工作区和 git 里**                                   | 读文件、`git diff`、跑测试都能拿到，比「记忆」可靠                                               |
| 更早的细节   | 日志里还在（系统能重放、审计）；模型只能重新调工具取回                              | 重读文件、重跑命令                                                                    |

三个要点：

- **摘要是有结构的**：不是「聊了些啥」，而是按「目标 / 未答问题 / 正在做 / 下一步 / 已完成 / 决定 / 约束 / 精确标识 / 未验证」这类字段写（OpenClaw 的 checkpoint 就是这 9 个标题），所以要求、约束、改过的文件与函数大概率都在里面。
- **头尾不动**：原始需求在头部原文，最近的改动在尾部原文（刚 edit 的 diff 还在）——被压的只是「中间那段探索」。
- **代码的真相永远在文件系统里**：模型要改代码，不需要「记得」代码；`read_file` / `git diff` / 测试就是它的记忆。上下文里的摘要只负责「别丢线索」，不负责「存代码」。

三家一句话：OpenClaw 的压缩是「旧消息换成结构化 checkpoint、写回会话记录」（原地更新）；OpenHands 是「不动旧事件，追加一条遗忘声明」；LangGraph 是「state 瘦身 / 摘要 messages」。三种做的是同一件事：**原文不进上下文，但可追溯**。

### 4.5 工具契约：Action → Observation

编码 Agent 手里工具很杂——读文件、写文件、bash、搜索、浏览器，还有 MCP 外来的。杂就带来两个问题：**模型给的参数谁来校验？程序怎么知道哪个动作危险、要人批？** OpenHands 用两样东西回答：**统一插头规格**（契约）+ **电器铭牌**（注解）。

![工具层的两条链：契约管「跑得对」，注解管「危不危险」](tool-contract-risk-chain.svg)

| 角色                | 是什么           | 关键约束                                                                    |
| ----------------- | ------------- | ----------------------------------------------------------------------- |
| `Action`          | Pydantic 入参模型 | 由模型给的 JSON 参数校验而来                                                       |
| `Observation`     | Pydantic 出参模型 | `to_llm_content()` 决定怎么回给模型                                             |
| `ToolExecutor`    | 业务逻辑          | `__call__(action) -> observation`；不知道事件、消息、会话                           |
| `ToolDefinition`  | 绑定 + 注册       | `create(conv_state, ...)` 工厂造有状态的工具                                     |
| `ToolAnnotations` | MCP 规范的行为提示   | `readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint` |

- **注册与发现**：`ToolRegistry` 解析 Tool 规格；MCP 工具通过 `mcp_config` 在初始化时发现，绕过 registry 直接进 `tools_map`；入参 schema 按 MCP `inputSchema` 懒生成。
- **风险预测**：对 `readOnlyHint=False` 的工具自动加 LLM 安全风险评估，供 4.6 节的确认逻辑使用。
- **并行**：`tool_concurrency_limit` 默认 1（串行，实验性）；调大后同一步的多个工具并发执行。配合 `TaskToolSet` + `register_agent`，可以把子任务委派给独立对话的子 Agent 并行跑。

**契约长什么样：以 RunCommand 为例**

```python
class RunCommandAction(Action):        # 入参：有 schema 的类，不是随便的 dict
    command: str
    timeout: int = 30

class RunCommandObservation(Observation):   # 出参：同样有 schema
    content: str
    exit_code: int
    def to_llm_content(self): ...           # 给模型看什么（怎么截断、怎么转文本）由它定
```

- 模型给的 JSON 先由 Pydantic 按 `RunCommandAction` 校验：类型不对、必填缺失、枚举越界 → 直接报错回给模型，**轮不到执行**。
- 执行器只认 `__call__(action) -> observation`，不知道事件、消息、会话；循环也只认「契约」，不知道工具是谁写的。
- 所以「强类型」= 校验发生在边界、工具能单测、新增工具（含 MCP 来的）不用改循环。类比：插头规格统一——对不上插不进去，插上了就知道会输出什么。

**注解：工具自己声明「我危不危险」**

借 MCP 规范的四个提示（hint）：

| 注解                | 问什么            | 例                   |
| ----------------- | -------------- | ------------------- |
| `readOnlyHint`    | 只读吗？           | 读文件 true；bash false |
| `destructiveHint` | 会破坏 / 不可逆吗？    | 删文件、改库 true         |
| `idempotentHint`  | 重试安全吗？         | 读 true；发消息 false    |
| `openWorldHint`   | 碰外部网络 / 未知世界吗？ | 搜索 true；本地计算 false  |

**自动分级：注解 → 打分 → 循环统一处理**

对 `readOnlyHint=false` 的工具，OpenHands 自动挂一层 LLM 安全风险评估（SecurityAnalyzer），每个动作落成 低 / 中 / 高：低 → 直接执行；中 → 记警告并执行；高 → 阻断并置 `WAITING_FOR_CONFIRMATION` 等人批（4.6 节）。「自动」的含义是：**不在每个工具里写 if 判断，也不靠模型自觉说「这个危险」**——风险级别由注解和分析器统一产出，循环照级别处理。

为什么：工具层不知道事件和会话，可以单独测、单独换；注解让「能不能并行、要不要审批」变成数据而不是口头约定。**一句话：工具杂 → 每个工具自带入出参 schema（校验有地方）+ 自带危险铭牌（分级有依据）；循环不管工具是谁写的，只认契约与风险级别。**

对照 TradingAgents：入参 / 出参 safeParse 就是契约那半，`parallelSafe` 属性决定并发是同一手法（属性变数据）；缺的是注解 → 风险分级 → 确认态这半。

两个坑（呼应 4.8 与 7.2 Q2）：注解只是 hint，作者把「写」标成「读」就会让判断失真；LLM 打分会被对抗样本骗，所以硬边界仍是沙箱 + 最小能力集合 + 默认确认。

### 4.6 安全与确认：确认是一个状态

- **风险分级**：`SecurityAnalyzer` 给每个动作打分——低 → 直接执行；中 → 记警告并执行；高 → 阻断并请求确认。
- **确认模式**：待确认动作存为 pending，会话状态置 `WAITING_FOR_CONFIRMATION`；下一个 step 的「① 待确认动作」会先执行它们。
- **用户拒绝**：产出 `UserRejectObservation`——拒绝本身也是一个事件，以工具消息的角色回给模型。

为什么：HITL 不是工具里的弹窗，而是会话状态机里的一个状态。只有这样才能暂停、恢复、重放、审计。

### 4.7 部署：同一份 Agent 代码，换 Workspace

- `Conversation(agent, workspace)` 是工厂：传路径或 `LocalWorkspace` → `LocalConversation`（进程内直接跑）；传 `RemoteWorkspace` → `RemoteConversation`（走 agent-server 的 HTTP / WebSocket）。
- Workspace 从 `LocalWorkspace` → `DockerWorkspace` → `RemoteAPIWorkspace` 升级，Agent 代码不变。

为什么：Agent 逻辑与执行环境解耦，本地实验 → 容器沙箱 → 多用户服务是同一套代码。代价是远程模式多一跳，调试链路更长。

### 4.8 取舍、60 秒口述与 TradingAgents 对照

三条取舍：

- **事件溯源**：可重放、可恢复、可审计；代价是日志增长，需要压缩与快照策略。
- **无状态 Agent + 可变 State**：边界清晰；代价是每一步都要从事件重建视图。
- **契约式工具**：好测好换；代价是注解写错会让风险判断失真。

> **60 秒口述**：OpenHands 是开源编码 Agent 平台，核心是事件溯源：一切交互都是不可变事件，追加进 EventLog，它是唯一真相；ConversationState 是唯一可变实体，Agent 本身无状态，每次 step 读事件、调模型、写新事件。step 内有六个动作，压缩、超窗、等确认都会提前 return，并把事件或状态写进日志。上下文超限时 Condenser 保留头尾、把中间总结成一条 Condensation 事件，记下被遗忘的事件 id——原文还在日志里。工具遵循 Action → Observation 契约，带 MCP 注解做风险分级，高风险动作进确认模式，状态置 WAITING_FOR_CONFIRMATION。同一份 Agent 代码可以从 LocalWorkspace 换到 Docker 或远程 agent-server。

| 关注点     | OpenHands                                            | TradingAgents（你的项目）                             |
| ------- | ---------------------------------------------------- | ----------------------------------------------- |
| 状态与恢复   | EventLog 是唯一真相，重放恢复                                  | 事件用于看，恢复只认 commit                               |
| 压缩      | Condensation 事件 + View 过滤 + 摘要                       | 裁剪把结果改写成指针 / 引用，原文留库                            |
| 子 Agent | TaskToolSet 委派、独立对话、可并行                              | run_agent 子 Agent，并发 4、每步总量 16、brief 上限 4000 字符 |
| 工具契约    | Action / Observation 的 Pydantic 模型 + ToolAnnotations | 入参 / 出参 safeParse 校验 + 引用解析                     |
| 触顶收尾    | 没有直接对应物                                              | 触顶后留一次不带工具的最终步                                  |

## 五、LangGraph：把流程画成图，把恢复做成超步

### 5.1 最小骨架

```python
from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END


class State(TypedDict):
    messages: Annotated[list, operator.add]   # channel + reducer：追加
    draft: str                                # 默认 reducer：后写覆盖


def plan(state: State):
    return {"draft": f"基于 {len(state['messages'])} 条输入的计划"}   # 只返回部分更新


def act(state: State):
    return {"messages": ["done"]}


builder = StateGraph(State)
builder.add_node("plan", plan)
builder.add_node("act", act)
builder.add_edge(START, "plan")
builder.add_conditional_edges("plan", lambda s: "act", {"act": "act"})
builder.add_edge("act", END)

graph = builder.compile(checkpointer=checkpointer)     # 不挂 checkpointer 就没有恢复

graph.invoke(
    {"messages": ["hi"]},
    config={"configurable": {"thread_id": "t1"}},      # 没有 thread_id 存取不了检查点
)
```

四个点：`State` 是 channels + reducers；节点返回**部分更新**；`compile` 时挂 checkpointer；`invoke` 必须带 `thread_id`。

### 5.2 超步与 checkpoint

![LangGraph 的超步与 checkpoint](langgraph-superstep.svg)

- **Pregel 式消息传递**：节点收到入边消息才变 active；并行节点在同一个超步；顺序节点占不同超步；没有活跃节点、也没有在途消息 → 运行结束。
- **落盘时机**：checkpointer 在每个超步边界存快照，**不在节点函数中途存**。所以节点中途崩溃，恢复时这个节点从头重跑。
- **快照字段**：`StateSnapshot` = values + next + tasks + metadata（外加 config / parent_config）；`pending writes`：同一个超步里已成功节点的写入已经落盘，恢复时不用重做它。
- **三把钥匙**：`thread_id` 是存取主键，`checkpoint_ns` 隔离子图，`checkpoint_id` 定位线程里的某一份快照；`durability` 可选 `exit`（最快，崩溃不恢复）/ `async`（异步落盘，崩溃有小概率丢最近一步）/ `sync`（下一步开始前同步写）——官方文档没写默认值，工程上别靠猜，显式传。

为什么：恢复的最小单位等于超步，「恢复要重跑多少」可预期；代价就是上一条——节点内部的崩溃要重跑整个节点，这直接引出 5.5 节的幂等要求。

### 5.3 状态合并：channel + reducer

![LangGraph 的状态合并：channel + reducer](langgraph-state-reducer.svg)

- State 的每个 key 是一个 **channel**；默认 reducer 是「right 覆盖 left」；节点返回的是部分更新，不是完整 state。
- reducer 签名：`new = reducer(left=当前值, right=节点更新)`。
- 三种常见规则：`add_messages`（追加 + 按 id 原地更新，HITL 改消息要用它）/ `operator.add`（纯追加）/ `Overwrite`（绕过 reducer 直接清空或替换）。
- 重置合并型字段必须显式用 `Overwrite`：返回空列表会被 reducer 当成「追加一个空」而保留旧值。

为什么：并行节点写同一个 key 必须有确定性的合并规则，否则结果依赖调度顺序。代价是 reducer 写错会悄悄累加（例如重试时消息重复追加）。

### 5.4 控制流：条件边、Command、Send

| 原语                          | 做什么                                             | 什么时候用                    | 注意                                 |
| --------------------------- | ----------------------------------------------- | ------------------------ | ---------------------------------- |
| 条件边 `add_conditional_edges` | 路由函数读 state，返回节点名 / `END` / 列表 / `Send`         | 只决定下一步去哪                 | 返回列表 → 下一个超步并行                     |
| `Command`                   | `update` + `goto`（+ `resume` / `graph`）         | 既要改状态又要路由；工具内部路由；中断后恢复   | 同一节点别混用静态边与 `Command` 动态路由，否则两条路都跑 |
| `Send`                      | `[Send("node", {"x": item}) for item in items]` | 运行时才知道要扇出多少份（map-reduce） | worker 写同一个 key，由 reducer 合并       |

- **节点粒度规则**：节点 = checkpoint 边界 = 重试边界 = 可以放 interrupt 的地方。纯计算不必单独成节点；节点里有多个带副作用的操作，包成 task——已完成的 task 结果会从 checkpoint 恢复，恢复时不用重做。

### 5.5 暂停与恢复：interrupt 的真实语义

![LangGraph interrupt 与 resume 的真实语义](langgraph-interrupt-resume.svg)

- 节点里调 `interrupt(payload)`：抛出暂停，值写进 checkpoint（快照的 tasks 里带 interrupt 数据）。
- 外部回答后，用同一 config 调 `invoke(Command(resume=value), config)`：图从断点恢复，**节点从头重跑**，这次 `interrupt()` 直接返回 `value`，然后继续执行节点后面的代码。
- 所以：**`interrupt()` 之前的副作用必须幂等**（幂等键、upsert、先读后写）。
- 语义区分：`invoke(dict, config)` 传新输入 = 从 START 开新回合；`invoke(Command(resume=...), config)` = 继续被中断的工作；`invoke(None, config)` = 续跑未完成工作。
- **时间旅行**：拿历史 `snapshot.config` 调用可以回放之后的节点；`update_state` 可以从任意检查点造分支。
- `BaseStore` 是跨 thread 的长期记忆，不能替代 checkpoint 做恢复依据。
- **递归上限**：`recursion_limit` 限制一次运行的超步数，默认 10,007（1.1.4 起；1.0.6–1.1.3 是 10,000），要在顶层 config 传，超限抛 `GraphRecursionError`。

### 5.6 什么时候不需要 LangGraph

只有一个 Agent、一轮工具循环、不需要暂停和并行 → 直接写 while 循环（OpenHands 和 OpenClaw 都没有用图）。图的价值在分支路由、并行扇出、超步级恢复、人机中断、按节点审计；为了一个 `if` 引入一整个状态机是负收益。

### 5.7 取舍与 60 秒口述

> **60 秒口述**：LangGraph 把 agent 流程建模成有状态图：State 是带 reducer 的 channels，节点读 state 返回部分更新，边决定下一步。执行是 Pregel 式超步，checkpointer 在每个超步边界落快照，所以崩溃后从最后完成的超步恢复，同一个超步里成功节点的写入也不会重做。控制流有三种：条件边、Command 和 Send。人工介入靠 interrupt：节点抛出暂停，回答用 Command(resume) 送回来，但节点会从头重跑，所以 interrupt 之前的副作用必须幂等。它解决的是多步、分支、并行和需要人确认的流程，简单的单 Agent 不该上它。

三个设计点：超步粒度的 checkpoint；reducer 决定并行写入怎么合并；interrupt 的重跑语义。

## 六、三者对照与选择链

### 6.1 一张总表

| 维度      | OpenClaw                              | OpenHands                    | LangGraph                   |
| ------- | ------------------------------------- | ---------------------------- | --------------------------- |
| 类型      | 自托管个人助手（TS）                           | 编码 Agent SDK（Python）         | 编排框架（Python / JS）           |
| 状态在哪    | 会话存档（默认 SQLite，旧版 JSONL）+ Markdown 记忆 | EventLog + ConversationState | State channels + checkpoint |
| 控制流     | run / attempt + 事件                    | step() 分支 + 事件类型             | 图：边 / Command / Send        |
| 落盘粒度    | 消息追加进会话存档；压缩前 flush 记忆                | 每条事件追加                       | 每个超步边界                      |
| 恢复方式    | 会话文件续读                                | 重放事件                         | 从 checkpoint 续跑             |
| 人机介入    | 工具审批 + elevated                       | 确认模式 + 暂停态                   | interrupt + resume          |
| 安全 / 沙箱 | 三层闸门内置                                | SecurityAnalyzer + 确认        | 不管，节点自己做                    |
| 最值得借鉴   | 会话分桶 + 权限分层                           | 日志即真相 + 压缩留痕                 | 超步恢复 + 幂等约定                 |
| 别拿来干什么  | 多租户 SaaS、要精确 SLA 的服务                  | 不需要沙箱的轻量问答                   | 单 Agent 单循环的小工具             |

### 6.2 选择链

1. **入口多、要常驻、要主动触发？** → 学 OpenClaw：sessionKey 分桶、lane 队列、主动检查与定时任务分工、三层闸门。
2. **一个任务要跑很多步、要靠状态恢复？** → 先定「日志是真相」还是「快照是真相」：OpenHands 的事件溯源（重放一切），或 LangGraph 的超步快照（只重跑最后一个超步）。
3. **步骤之间还有分支、并行、人工节点？** → 学 LangGraph：图 + reducer + interrupt。
4. **都不是** → while 循环 + 一张工具表就够了。

### 6.3 能抄回 TradingAgents 的四件事

1. **把「压缩」记成事件**：现在裁剪是把旧结果改写成指针、原文留库；可以再走一步——每次裁剪记下「折叠了哪些 id、摘要是什么」（OpenHands 的 `Condensation`），重放时就能还原当时的上下文边界。
2. **审批 / 暂停做成一等状态**：要做人机确认时，别在工具里弹窗——抄 OpenHands：待确认动作存 pending、会话状态置 `WAITING_FOR_CONFIRMATION`、下个 step 先执行它。
3. **给「可重跑范围」定幂等约定**：LangGraph 恢复是从节点头重跑，所以要求副作用幂等；你以 commit 为恢复边界，同样要把每个 commit 之后「哪些工具可以安全重放」写清楚。
4. **多入口时用会话键分桶**：如果接更多聊天入口，抄 OpenClaw 的 sessionKey——串行单位是会话，不是整个进程。

### 6.4 没有图的 ReAct 怎么 checkpoint：追加日志的落点与陈旧数据（2026-12 源码口径）

ReAct 循环是线性的（`user → llm → (tool → llm)* → reply`），没有分支、并行扇出、人工节点，所以「执行到哪」永远等于日志的尾部——**没有 LangGraph 那种图状态的 checkpoint**。控制流由 ReAct（模型）自主决定，**落盘由宿主在每个事件后固定执行**，模型没有「这次不落盘」的选项。被叫做 checkpoint 的东西要分三类看：

| 说法 | 是什么 | 产物 |
| --- | --- | --- |
| 崩溃 / 重启后接着跑 | **追加日志 + 持久输入行**，不是快照 | 读日志重建模型视图 |
| 上下文压缩 | compaction 的产物（OpenClaw 文档原词就叫 checkpoint） | 一条摘要条目 / 新代际行替换旧历史 |
| 优雅停机 / 重启恢复 | **恢复标记**（resume marker），不是摘要 | 记「恢复到哪、还有哪些输入未消费」 |

**落点时机**一句话：**所有工具调用一视同仁**——调用前写意图行并落盘（查询也写，否则恢复时「有结果无调用」），执行后写结果行并落盘、**再**回调 / 推 UI。「不可逆」和「用户可见」不是代码里的分支，而是解释这个统一顺序为何必须如此的两条理由：意图必须先于副作用落盘，结果必须先于用户可见落盘；再加三个状态边界（输入准入、压缩前、轮末）。

![没有图的 ReAct 怎么 checkpoint：追加日志与五个写入点](react-append-log-landing.svg)

| 落点 | 为什么选这里 | Hermes（`~/quant/agent-src/hermes-agent`） | OpenClaw（`~/quant/agent-src/openclaw`） |
| --- | --- | --- | --- |
| ① 用户输入准入 | 输入先可靠落库，才谈得上重放；消费标记防重 | 回合开始 append user 行并 `_persist_session`（`agent/turn_context.py:1321`） | 「Inbound messages can be persisted before their turn enters the mailbox」（`docs/concepts/queue.md:23`），accepted row 一直拥有该输入直到 transcript 消费（`:287`） |
| ② 模型给出 `tool_calls`、**工具执行之前** | **先写意图**：外部副作用不可撤销，崩了库里要看得出「发出过这个调用」 | `agent/turn_tool_round.py:126` append 后 `:144-146` flush，注释原话：“Persist the tool-call turn before any tool side effects so resume sees the executed block if a destructive tool restarts Hermes” | transcript 追加式条目（`id` + `parentId`）；流式开始前先记 writer claim，每次写带 `expectedWriterRunId`（`docs/concepts/agent-loop.md:54`） |
| ③ 工具结果返回时 | **先落库、再发回调**：否则 UI 看到了库里却没有；且工具副作用可能把进程杀掉 | `agent/tool_executor.py:1160` append → `_flush_session_db_after_tool_progress` → **之后**才 `tool.completed` 回调；函数注释（`:214`）：“Flush tool-call progress to the session DB before any UI sees it (a tool side effect can kill the process before turn-end persistence runs)” | `tool_result_persist` 钩子**同步**在工具结果写入前跑（`docs/concepts/agent-loop.md:102`）；“Completed tool results stay in the transcript”（`:222`） |
| ④ 异常分支 | 取消 / 跳过 / 参数非法也要补一行 tool 结果，否则历史断在「有调用无结果」 | `agent/tool_executor.py:1616 / 1790 / 1925 / 1956`：cancelled、skipped、invalid arguments 都补行 + flush | 失败有失败通知或终态记录；已完成工具结果保留 |
| ⑤ 压缩前 + 轮末 | 压缩基线不能漏掉未落库的行；回复先落库再外发 | `agent/conversation_compression.py:2720` 压缩前先 flush；`agent/turn_final_response.py:360` 轮末 `_persist_session`（失败不中止本轮、靠重试） | 压缩生成为 `compaction` 条目（`firstKeptEntryId`、`tokensBefore`），生成期间新追加的消息保留；active branch 变了就中止不写（`docs/concepts/compaction.md:78`） |

**不写的地方**：流式 token 中间不落库——半截 assistant 没有语义，落库会污染历史。Hermes 被打断时只把可见 partial 作为 `finish_reason: interrupted` 行落（`agent/turn_api_call.py:205-215`）。

**为什么不是「每步存全量快照」**：

1. **先写后做（write-ahead）**：把「意图」当 WAL 写进去，副作用后补「结果」。崩在 ② 和 ③ 之间 → 库里是「意图在、结果无」：Hermes 的 `adopt_unanswered_turn`（`agent/session_persistence.py:127`）就是靠这条尾巴看出「上轮没答完、把 DM 收养回来重跑」；OpenClaw 用未消费输入行 + transcript 消费记录对账。
2. **可见性栅栏（durability fence）**：先落库，再发 `tool.completed`、再流给 UI——代码注释里用的就是这个词。
3. **幂等键配落点**：Hermes 用 `message_uid` / `tool_call_uids`（`agent/session_persistence.py:386` `_reserve_batch_uids` 注释：重试不带上次写的 ID 就会多插一条请求）+ `session_turn_leases` 单写者租约；OpenClaw 用 `inputKey` 幂等 + `expectedWriterRunId` 栅栏。
4. **成本**：追加日志只写**增量**（一条条目 / 一批新增行，一个事务，`agent/session_persistence.py:422`），代价 O(新增)；LangGraph 每超步写**全量 state**，代价 O(状态大小 × 步数)——所以两家敢「每步、每个工具都写」。

实现风格的差别：**OpenClaw 是条目驱动**（transcript 每条 entry 即一次追加，`id`+`parentId` 成树）；**Hermes 是 flush 驱动**（内存里维护 messages 列表 + 增量游标，在耐久栅栏处批量事务写）。

**追加日志的老数据：会被旧数据带偏吗？** 会——append-only 不会消灭「同一事实的多个版本」，两家靠三层把它压住：

- **读侧投影**：模型只看活动视图。OpenClaw 的模型上下文跟着「最近一次 reset / compaction」走，更早的消息和旧压缩摘要不会重新出现（`docs/reference/session-management-compaction/schema.md:92`）；Hermes 的 `get_messages` 默认 `include_compacted=False`、`include_inactive=False`，即 `TranscriptView.ACTIVE`（`hermes_state.py:449-458`）——旧行留在库里，只给审计和检索，不给模型。
- **写侧防交错**：OpenClaw 每个 run 先记 writer claim、每次写校验 `expectedWriterRunId`（`docs/concepts/agent-loop.md:54`）；Hermes 用 turn lease、uid 幂等、压缩锁和压缩前 preflush，避免并发追加把历史写乱。
- **摘要只记最新**：OpenClaw 的 checkpoint 规则写明「后面有消息完成、修改或取消了某件事，只记最新状态」；用户消息逐字保留并用编号引用，精确标识符逐字抄，`Unverified` 单列没核实的结论；Hermes 记忆评审规定「同一事实不写两个库」「一次性请求不算长期偏好」。

**仍然会发生的四种**（承认代价，别答「不会」）：

1. **冻结快照**：Hermes 的记忆在会话启动时冻结注入，本会话中途写的新事实本会话看不到；旧值还留在 prompt 里，直到 `/new` 或压缩重建。
2. **跨会话不同步**：A 会话改了 `MEMORY.md`，B 会话的快照仍是旧的。
3. **工具前后不一致**：先查到「端口 8080」后查到「9090」，两条都在历史里，模型可能引用旧那条——没有机制强制新覆盖旧，靠摘要的「只记最新状态」和回查工具（OpenClaw `sessions_search` / `sessions_history`，Hermes `session_search`）。
4. **摘要走样**：所以才有 `qualityDegraded` 警告、`Unverified` 段和「用户消息逐字保留」。

结论一句：**对话日志是过程证据，不是事务状态**——真正需要强一致的事实（仓位、订单、余额）要放数据库、用工具查，不能只寄存在历史或记忆里。

**60 秒口述**：两家都是 ReAct 循环，没有图，所以没有图状态 checkpoint；控制流自主、落盘固定——写不写、写哪由宿主在每个事件后的钩子点决定，模型管不着。「不可逆/可见」只管前后顺序：不可逆先写意图再执行，可见先落库再回调。写盘物三类：逐事件日志（一直追加，查询也写）、压缩摘要（决定模型看到什么）、恢复标记（只记恢复到哪与未消费队列）。老数据并存的问题靠活动视图投影、单写者和「摘要只记最新」收着，但冻结快照、跨会话和工具结果前后不一致仍会带偏模型——所以强一致状态必须落数据库。

## 七、深挖：每个项目的失效边界与规模推演

面试官聊开源项目，不会停在「它怎么做的」。通常按四层往下压：

- **L1 是什么**：能不能把机制讲清楚（第二～五章）。
- **L2 为什么**：取舍是什么、被否的方案是什么（第二～五章各「取舍」节）。
- **L3 什么时候坏**：什么输入、什么配置、什么对抗能让它失效？失效后靠什么兜底？（本章；企业横切清单在第八章）
- **L4 翻十倍与重做**：哪个维度翻十倍先炸？如果重来会改哪？（第九、十章）

![面试深挖的四层台阶](interview-depth-layers.svg)

下面每个项目 4 道追问。每题第一行是「一句话」结论，后面按**事实**（官方文档口径）和**判断 / 推演**（架构推理）分开写。

### 7.1 OpenClaw 深挖

**Q1：单 Gateway 是单点，怎么水平扩展？同一个 sessionKey 的消息怎么保证不被两个实例同时跑？**

**一句话**：先把会话存储、lane 队列、渠道连接外置，再按 sessionKey 粘性分片——要搬的是状态与串行，不是推理。

- 事实：Gateway 是单守护进程，会话存本地文件，lane / queue 在内存；会话文件的并发写要求单写者（文件锁是 opt-in 的）。官方定位是单机自托管，没有多实例方案。
- 为什么不能直接多开：多实例会让同一个 sessionKey 的消息落到两个进程——同一份 JSONL 两个写者互相覆盖，同一会话的两段上下文并行交错。问题不在 Gateway 代码，而在「状态在本地 + 串行在内存」这个前提。
- 翻十倍（会话数 ×10）：最先炸的不是 LLM，是 ① 单进程里按会话开的运行资源；② 本地 JSONL 追加与文件句柄；③ 渠道出站限流。改造顺序：会话存储外置（DB / 对象存储 + 每会话写租约）→ 按 sessionKey 哈希分片到多个 Gateway，粘性路由（同 key 永远同 shard）→ 队列与锁外置（单 key 单租约，shard 挂了租约过期可接管）→ 渠道连接层和调度层分开，连接可多副本。
- 判断：别改 Agent 循环，也别改三层闸门；要动的是「状态与队列的物理位置」。只要保住「同一 key 单写者」，串行语义就还在。

![把单机 OpenClaw 改成多实例：先动哪三样](openclaw-scale-out.svg)

**Q2：prompt 注入把模型说服了，OpenClaw 还剩哪几道防线？每道在什么条件下失效？**

**一句话**：剩四道防线，拦的是能力不是意图。

| 防线                | 拦什么          | 失效条件                                   |
| ----------------- | ------------ | -------------------------------------- |
| 工具策略 allow / deny | 模型调不到没被允许的工具 | 配置过宽；子 Agent 收紧规则写错；把危险工具配进默认集合        |
| Docker 沙箱         | 限制执行环境与出站网络  | network 没关；自定义镜像带密钥；把宿主机目录挂进去；装包把只读根放开 |
| 人工审批              | 高风险动作要人点头    | 审批疲劳；审批卡片只写工具名不写完整参数；elevated 一开就长期有效  |
| 身份边界              | 陌生发送者的指令不生效  | 群聊里任何成员都能唤起；identityLinks 配错把陌生人映射成主用户 |
| 记忆（反向）            | 不是防线，是攻击面    | 投毒记忆写进 MEMORY.md 后，后续每个会话都「自带指令」       |

- 判断：真正的防线是默认拒绝 + 最小能力集合 + 出站网络关闭 + 审计；系统提示词从来不算防线。被追问「为什么不直接 deny 而要审批」：可逆操作用审批换效率，不可逆操作能拦就拦；审批的价值取决于审批卡片上的信息完整度。

**Q3：记忆为什么用 Markdown 文件？什么时候这套会坏？**

**一句话**：文件对人可读、对模型可写、不需要 schema 迁移；坏在三处——并发写、膨胀被截断、多租户不是一个目录边界。

- 为什么：模型能直接读写；人可读、可 diff、可 git；不需要 schema 迁移；检索靠可重建的索引。
- 什么时候坏：① 并发写（单文件靠单写者 / 文件锁）；② 记忆膨胀（每次读今天 + 昨天扛得住，但 `MEMORY.md` 越来越大，要靠摘要或人工整理）；③ 多租户——工作区是一个目录，不是租户边界，隔离得靠操作系统账号或容器；④ 检索召回错——查错一条记忆比没有记忆更糟，模型会把错事实当真。
- 判断：真相层保留文件没问题，但索引要当「可重建的二级索引」；写记忆要可审计、可按条删除，否则投毒与膨胀都没法治。

**Q4：主动检查每 30 分钟跑一次，成本怎么摊？20 个 agent 挂一天是多少轮？**

**一句话**：30 分钟一次 = 48 轮 / 天 / agent，20 个就是 960 轮 / 天；成本靠「没事不出声 + 轻上下文 + 日预算」压。

- 事实：默认的 Proactive check 任务每 30 分钟跑一次，用主会话、等空闲、投递 owner 私聊；没更新回 `NO_REPLY`；可配 `activeHours`、`idleOnly`、隔离执行风格。
- 算一笔（推演）：48 轮 / 天 / agent × 20 = 960 轮 / 天。每轮带主会话上下文，token 成本随主会话变长而涨——这是「常驻」的固定税。
- 兜底：沉默机制（没事 `NO_REPLY`）、隔离或轻上下文执行（不拖整段主会话）、把检查清单缩到只有「值得主动说的事」、事件驱动优先（后台任务完成 / 任务阻塞走即时 follow-up，不必轮询）、按 agent 的日预算配额。
- 判断：常驻助手最大的成本项不是对话，是主动轮次；面试里能主动说出这一条，比背任何一种架构都值钱。

### 7.2 OpenHands 深挖

**Q1：EventLog 只增不减，跑 1000 个长任务 / 天，存储和恢复怎么算？为什么不会爆？**

**一句话**：日志按事件数线性涨，单任务约 400KB、千任务 / 天约 400MB / 天；靠「周期快照 + 冷热分层 + 大结果外置」压住读放大。

- 事实：Condenser 只改给 LLM 的 View，不删 EventLog；所以日志随时间线性增长，这是事件溯源的固有代价。
- 算一笔（推演）：每任务 200 条事件 × 平均 2KB = 400KB / 任务；1000 任务 / 天 = 400MB / 天，一年约 146GB 原始日志。工具输出是主要变数，命令输出几 MB 很常见，实际可能再 ×5–10。恢复 1 个任务 = 重放 200 条事件；第三方论文解读的口径是 358 条事件重放约 18.9ms（不是官方基准），单任务很便宜，但批量恢复 / 时间旅行按事件量线性变贵。
- 什么时候炸：① 存储成本线性；② 恢复时间随会话变长而变差（SLA 里这条会先红）；③ 大结果事件（命令输出、文件内容）单条 MB 级。
- 改法：**快照 + 日志**——按周期把 ConversationState 物化一份快照，恢复时「快照 + 之后的日志」重放；日志冷热分层，冷数据归档进对象存储；大结果外置只存引用；按租户 TTL。
- 判断：事件溯源不是「不用存状态」，是把「每次写状态」换成「写事件 + 读时物化」；读放大必须靠快照压住。SDK 把压缩做在视图层，存储层的快照要生产自己补。

**Q2：安全分析用 LLM 给命令风险打分——它错了怎么办？**

**一句话**：LLM 打分只是降噪器；硬边界是确定性的三件——最小能力集合、隔离执行环境、默认确认。

- 事实：SecurityAnalyzer 给动作打低 / 中 / 高，低直接执行、中记警告、高阻断并请求确认；`readOnlyHint=false` 的工具自动加 LLM 风险预测。
- 失败模式：对抗性输入（base64、借道 python、拼接命令）能骗过分类器；同一动作不同上下文评分不一致；分类器换模型后阈值漂移；多一次 LLM 调用就多一份延迟与成本。
- 判断：它只是降噪器，不是硬边界。硬边界是三件确定性的事：能力集合（只给必要工具，最小权限）、执行环境（容器 / 无网 / 只读根）、默认确认（高风险默认要人点）。被否方案：纯黑名单（漏）、纯人工确认（疲劳）、纯 LLM 分类（可骗）——三层叠加才是答案。
- 顺带一句：TradingAgents 里入参 / 出参的 safeParse 是「契约正确性」，不是「安全分析」，两者别混。

**Q3：为什么用事件溯源，而不是每步存一份完整 state 快照？**

**一句话**：快照读快但写放大、没历史；事件溯源写小、可审计，但要靠周期快照把重放压短——两家最后都走到「日志 + 快照」。

- 对比：快照读 O(1)、实现简单，但每步全量序列化写放大，且只留最新一份、没有历史；事件溯源写小、天然审计与时间旅行、多消费者，代价是重放与日志增长。
- 合流：事件溯源 + 周期物化快照，就是 LangGraph 的「超步 checkpoint + pending writes」。三家其实在往同一个点靠：**写路径轻，读路径用快照加速**。
- 规模：事件数 ×10 → 重放时间 ×10；快照间隔是「恢复 SLA ↔ 存储成本」的旋钮。
- 隐私硬题：不可变日志遇到「删除用户数据」怎么办？物理删单条会破坏重放一致性。做法：按用户密钥加密、删密钥（crypto-shredding），或者追加「删除事件」并在所有投影里脱敏；审计保留脱敏视图。这是架构决策，不是 SDK 能力。

**Q4：并行工具默认 1——为什么不敢默认开？**

**一句话**：并发会让共享状态竞态、偶发地错；默认串行是「稳定地慢」，要开并发先让工具声明读写资源。

- 事实：`tool_concurrency_limit` 默认 1（串行），文档标实验性；并发风险是共享状态（同一文件、同一仓库、有状态 bash）、死锁与资源耗尽。
- 判断：默认串行是对的选择——「稳定地慢」好过「偶发地错」。要开并发，先给每个工具声明读 / 写什么资源，调度器按资源分区：读并发、写互斥（Claude Code 的「读并发、写串行」就是这个形状）。
- 回看 TradingAgents：你已经做了「连续 parallelSafe 才成组」——并发安全是工具属性，不是调度器拍脑袋。

### 7.3 LangGraph 深挖

**Q1：挂上 Postgres checkpointer，两个 worker 同时跑同一个 thread_id，会怎样？**

**一句话**：不会互斥——checkpointer 只管存取不管锁；同 thread 串行是调用方的活（锁 / 租约 / 单写者分区）。

- 事实：checkpointer 只负责按 thread_id 存取快照；官方 checkpointer 文档没有承诺、也没有讨论同一 thread 的并发互斥；默认每个超步写全量 channel 值。
- 推演：两个 run 各自读到同一份 checkpoint，各自执行、各自写回 → 后写覆盖前写，丢一个分支的状态；如果 state 里有累加型 reducer，两次写入会合并（顺序不定）；外部副作用执行两次。
- 所以串行化是调用方的职责：按 thread_id 加锁 / 租约（DB 行锁、Redis 锁），或「一个 thread 固定一个 worker」的单写者分区，或交给平台层的 run 调度。
- 类比：这和 OpenClaw 的 sessionKey 单写者、OpenHands 的 FIFO 锁是同一个问题——只是 LangGraph 把它留给了你。

**Q2：state 里的 messages 越滚越大，checkpoint 先炸哪里？**

**一句话**：写入 ≈ 超步数 × state 大小，state 随步数涨就是 O(N²)；最便宜的优化是 state 里只放 handle。

- 事实（官方文档原话）：默认每个超步把每个 state channel 的完整值写进 checkpoint；累积型 channel（如 messages）会让存储持续增长。LangGraph ≥ 1.2 提供 DeltaChannel（beta），只存增量，体积从每步 O(N) 降到 O(1)。
- 算例（推演）：代价 = 超步数 × state 大小；state 随步数线性增长时，总写入约 O(N²)。100 个超步、state 从 20KB 涨到 100KB → 单会话写入约 6MB；如果 state 里塞了 1MB 的检索结果，就变成 100MB 级。

![checkpoint 的成本 = 超步数 × state 大小](langgraph-checkpoint-cost.svg)

- 优化（代价从低到高）：① state 只放 handle，大对象进外部存储；② 限制历史版本保留数；③ DeltaChannel（≥1.2，beta）；④ durability 从 sync 降到 async / exit；⑤ 压缩 messages 本身（摘要历史）。
- 判断：**「什么该进 state」是架构设计，不是配置**。state 里只放「重放必须的」，结果正文一律外置。

**Q3：interrupt 的「从头重跑」在真实业务里会踩什么坑？**

**一句话**：副作用会执行两次；最便宜的修法是把副作用挪到 interrupt 之后，再加幂等键。

- 场景：节点里先调支付 / 发短信 / 写库，再 interrupt 问「确认吗」；resume 时节点从头重跑，支付调了两次。
- 四层解法：① 幂等键 / upsert；② 把副作用挪到 interrupt 之后（先问、再做）；③ 把「问」拆成独立节点，问之前的节点保持纯函数；④ 外部调用走 outbox / 事件表。多数时候 ② 最便宜。
- 反向问：为什么不从暂停那一行继续？要序列化 Python 调用栈 / 协程，跨进程重启后极脆弱；所以「重跑 + 幂等」是工程上唯一现实的选择——理解了这一点，所有框架的 HITL 都长这样。
- 规模：节点越大、重跑越贵 → interrupt 放节点边界、节点要小且纯。

**Q4：并行分支的 reducer 合并顺序不定，怎么保证结果对？**

**一句话**：默认后写覆盖会丢增量；并行写入的 reducer 至少要满足结合律。

- 默认 reducer 是后写覆盖 → 数值型 count 并发写会被覆盖丢增量；要用可结合的 reducer（如 operator.add / 自定义累加）而不是覆盖。
- 并行合并对 reducer 的要求至少是结合律（交换律看语义）；否则「重放」与「实时」可能得到不同结果。
- 反例：把「最近一次结果」当列表更新、在 state 里生成随机 id 或时间戳——重放对不上。

## 八、横切面：企业级就绪清单

三个项目都是单用户 / 自托管 / 库，搬进公司，面试官问的是「鉴权、多租户、成本、可观测、降级、合规、评测怎么做」。逐项打分（按官方文档描述的能力做相对评估，不是严格评测），并说清「不做会怎样」：

| 横切项      | OpenClaw                           | OpenHands                | LangGraph          | 落地要补什么                                    | 优先级 |
| -------- | ---------------------------------- | ------------------------ | ------------------ | ----------------------------------------- | --- |
| 身份鉴权与授权  | 部分（Gateway token / 配对 / 远程边界，单机口径） | 部分（agent-server API key） | 无（库）               | SSO / RBAC；thread 级 owner；谁能 resume、谁能批准  | P0  |
| 多租户与隔离   | 部分（多 agent、沙箱 scope，非租户边界）         | 部分（每会话 workspace，可多用户）   | 无（thread_id 无租户概念） | tenant_id 进所有存储键；行级权限；配额                  | P0  |
| 成本与配额    | 无硬预算闸（有模型回退）                       | 有成本统计，无硬闸                | 无（平台层有）            | 每租户 / 每任务 token 与金额上限、超额降级                | P0  |
| 可观测      | 有事件与日志                             | 有事件流与 stats              | 有图与 tracing 挂钩     | OpenTelemetry、trace_id 贯穿、失败告警、成本看板       | P0  |
| 审计与合规    | 有审计日志                              | 有事件日志（含用户输入）             | 无                  | 敏感字段脱敏；审批留痕；删除请求（crypto-shredding / 投影脱敏） | P0  |
| 降级与容错    | 模型回退、自动化任务可禁用                      | LLM 重试、每步原子              | 节点重试、durability    | 熔断、限流、分级超时、队列背压                           | P1  |
| 会话持久化与迁移 | 有（本地文件）                            | 有（事件持久化目录）               | 有（checkpointer）    | TTL / 归档、schema 版本与迁移、备份恢复演练              | P1  |
| 评测与门禁    | 无                                  | 无                        | 无                  | 离线评测集、回归门禁、LLM-as-judge、灰度 A/B            | P1  |
| 变更管理     | 技能热重载 / 快照                         | 无                        | 无                  | prompt / 工具 / 技能版本化（bundle_id 进 trace）    | P2  |

**工具风险分级是横切的第一道题**——不管用谁的框架，先把工具标成三档，再谈 HITL：

![工具按风险分级：越不可逆，控制越重](tool-risk-tiers.svg)

P0 / P1 / P2 整改顺序（按投入产出）：

1. **P0**：thread / 会话级授权与 owner 校验；状态持久化 + 备份；LLM 成本硬上限；工具默认拒绝 + 审计；离线评测门禁。
2. **P1**：多租户 namespace 与行级隔离；指标与告警；幂等与重试规范；schema 版本迁移。
3. **P2**：多实例分片与租约、长记忆治理、自动 A/B 与成本优化。

### 8.1 本节答疑：企业级这套和互联网后台是不是一回事？

**问**：企业级的构造方式，互联网和 Agent 上感觉没区别，都是多租户这些？

**答**：骨架确实是同一套老手艺，八成照搬；但 Agent 把三件事从「工程细节」抬成了「架构决策」——成本、质量、信任边界。

| 维度     | 互联网后台的老做法                        | Agent 的增量差异                                                          | 结论                                              |
| ------ | -------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------- |
| 鉴权与多租户 | SSO / RBAC / 租户 namespace / 行级权限 | 权限对象多了一层「Agent 代表谁操作」（委派链、最小权限）；隔离要覆盖会话、记忆、技能三类状态                    | 骨架照搬，加委派语义                                      |
| 隔离     | 数据隔离、网络隔离                        | 运行时隔离：每个租户的工具白名单、沙箱、出网、可访问目录；副作用不可逆（发消息、改库、转账），不是行级权限能挡住的            | 能力隔离 + 沙箱 + 审批，不能只靠 ACL                         |
| 成本     | 容量规划，成本随 QPS 近似线性                | 成本随「步数 × 上下文 × 模型」浮动，失败重试会放大；缓存命中与否差一个量级                             | 从容量规划变成「计量 + 硬预算 + 降级 + 缓存策略」                   |
| 质量与发布  | 单测 + 集成测试，确定性断言                  | 输出非确定：同一输入两次结果不同；要统计指标（成功率、pass^k）、LLM-as-judge 校准、评测集当回归门禁          | 评测升级为一级工程（13.3 节）                               |
| 信任边界   | 数据是数据，租户数据不可互读                   | 内容可能是指令（间接注入）：网页、邮件、RAG 文档、记忆都能左右模型行为；跨租户的知识 / 记忆是攻击面                | 多租户隔离之外，还要来源标注 + 不可信内容处理 + 记忆投毒防线（3.8 / 13.2 节） |
| 变更管理   | 代码与配置版本化、灰度、回滚                   | prompt / 技能 / 记忆是运行时资产，甚至会被 Agent 自己改写（Hermes 学习闭环）→ 审计对象从「代码」扩到「行为」 | 版本化 + 回滚 + 审计要覆盖运行时资产                           |

一句收口：**企业的门槛没变——身份、隔离、账本、门禁；变的是「隔离要隔离能力，账本要算推理，门禁要评非确定性，内容本身可能是攻击面」。** 面试时先答「骨架和互联网后台同构、可复用成熟方案」，再答这四条增量，就是架构师口径。

## 九、规模翻十倍的推演

面试官问「翻十倍会怎样」，先说维度——不给维度就说「加机器」是减分项。五个维度各有一套先炸链路：

| 放大维度 ×10    | 最先炸的点                             | 典型症状             | 改法                      | 三个项目对应                               |
| ----------- | --------------------------------- | ---------------- | ----------------------- | ------------------------------------ |
| 并发会话数       | 内存里的会话与队列、文件句柄、出站渠道限流             | 延迟抖动、429、内存涨     | 会话外置 + 粘性分片 + 队列外置      | OpenClaw：lane / queue 在内存（7.1 Q1）    |
| 单会话步数       | 上下文 token、压缩耗时、重放时间、checkpoint 写入 | 第 30 步后每步变慢、恢复变慢 | 压缩 + 快照 + state 瘦身      | OpenHands 日志重放；LangGraph 超步 × state  |
| 单条结果大小      | 上下文被一条结果塞满、每步重复携带、序列化变慢           | 压缩频繁触发、模型开始忘事    | 结果外置 + 引用 / 指针 + 分页读    | OpenHands View 过滤；TradingAgents 引用指针 |
| 并行工具数 / 审批量 | 共享资源竞态、审批队列堆积                     | 偶发文件冲突、人工成瓶颈     | 资源声明 + 读并发写互斥 + 批量审批    | OpenHands 并发默认 1；OpenClaw 审批         |
| 历史存量（留存）    | 存储成本、重放时长、备份窗口                    | 账单涨、恢复超 SLA      | TTL / 冷归档 / 快照 / 删除请求处理 | OpenHands 日志；OpenClaw JSONL          |

四个能当场写出来的估算式：

- 上下文成本 ≈ 每步 token × 步数（压缩后 ≈ 段数 × 摘要 + 尾部长）
- checkpoint 写入 ≈ 超步数 × state 大小
- 事件日志 ≈ 事件数 × 平均事件大小（大结果主导）
- 恢复时间 ≈ 最近快照之后的事件数 × 单条重放耗时

面试话术：「这个系统翻十倍，我先问是哪个维度翻十倍——如果是单任务步数，先炸上下文与恢复；如果是并发会话，先炸队列与单写者；对应地，我会先把 X 外置 / 加 Y 接口。」

## 十、换你做：架构师级设计题与答题骨架

架构师面试常给开放题，考的不是「选什么框架」，是**先问约束、再定形态、再谈取舍、最后给兜底**。四道题 + 一道评估题，每题都写清「借三者各什么」。

### 10.1 企业级审批 Agent（IM 进入 → 查规则 → 给建议 → 高风险人工确认 → 落库）

**结论**：单体多工具 + 显式审批状态机；HITL 用「前端确认工具 + 后端执行工具」双工具，AI 不能绕过确认落库。

- 约束：内部员工；失败代价 = 错批 / 错放款，不可逆；已有 IM、审批流、规则库。
- 形态：对话 + 审批 → 单体多工具 + 显式状态机；不要多 Agent 自由对话（责任无法界定、审计讲不清）。
- 映射：入口会话抄 OpenClaw（sessionKey 单会话串行，防重复提交）；审批状态机抄 OpenHands（待确认动作 pending、状态 WAITING_FOR_CONFIRMATION、下步先执行）；审计抄事件日志（append-only，谁在何时批准了什么）；暂停恢复可用 LangGraph interrupt（注意重跑幂等）。
- **HITL 双工具**：前端确认工具只写「确认意图」（带业务单号），后端执行工具服务端二次校验——校验审批单 id、token、权限、金额限额，AI 永远不能绕过确认直接落库。
- 兜底：幂等键防重复提交；审批卡片必须展示完整参数；大额加双人复核；对账任务日终核对。

### 10.2 7×24 多租户客服 Agent，接 5 个渠道

**结论**：路由 + 垂直 Agent，不要单体大 prompt；租户隔离靠 namespace + 行级权限 + 每租户配额。

- 映射：渠道层抄 OpenClaw 的 gateway（tenant_id + channel + peer 进 sessionKey）；意图层三级路由（关键词预筛 → LLM 分类 → 置信度兜底）；知识用 RAG（bge-m3 + pgvector HNSW），不要拿 Markdown 记忆当租户知识库；工单 / 退款工具走 HITL 双工具；租户隔离靠 namespace + 行级权限 + 每租户配额。
- 关键决策：「路由 + 垂直 Agent」而不是「单体大 prompt」——意图域不同、工具权限不同、评测口径不同。
- 兜底：三层降级（模型 → 规则 → 转人工）；token 预算截断；每租户成本硬闸。

### 10.3 一小时不崩的代码修复 Agent

**结论**：循环抄 OpenHands（事件日志 + Condenser + 沙箱），人工审查节点用 LangGraph 的 interrupt，每任务独立容器。

- 映射：循环抄 OpenHands（事件日志 + Condenser + 沙箱 + 确认模式）；任务编排 / 人工审查节点用 LangGraph（interrupt 在节点边界）；每任务独立容器，读并发写串行。
- 关键决策：事件溯源做审计与恢复（而非「内存里跑完算数」）；沙箱放远端（DockerWorkspace / agent-server）而不是宿主机；每步 token 预算 + 触顶留一次不带工具的收尾（TradingAgents 已有）。
- 兜底：stuck 检测（步数 / 重复动作 / 无进展）；工具结果外置引用；失败快照可回放。

### 10.4 在单体系统里嵌一个 Agent 小助手（低风险）

**结论**：while 循环 + 工具白名单 + 限流 + 可选确认；不上状态机、不上事件溯源、不自研网关。

- 形态：while 循环 + 工具白名单 + 限流 + 可选确认。不要 LangGraph（5.6 节），不要事件溯源（快照够），不要自研网关（复用现有鉴权）。
- 判断：为一句 if 上状态机、为一次查询上事件溯源，是架构师最该避免的过度设计。

### 10.5 评估一个开源 Agent 能不能进公司：10 个维度

| 维度     | 判据（一句话）                                     |
| ------ | ------------------------------------------- |
| 许可证    | MIT / Apache 可商用？有没有附加条款                    |
| 维护风险   | 是否已进维护模式（AutoGen 2026-03 的教训）；近 6 个月提交与发布节奏 |
| 依赖与锁定  | 换模型 / 换存储 / 换协议的成本；有没有 MCP 这类标准出口           |
| 安全模型   | 沙箱、审批、密钥边界是不是内建；有没有「默认拒绝」                   |
| 审计与可观测 | 是否事件化 / 可挂 tracing；日志里有没有敏感信息               |
| 扩展点    | 自定义工具 / 技能 / 中间件的接入成本                       |
| 可测试性   | 节点 / 工具 / 流程能否单测；有没有评测钩子                    |
| 数据合规   | 数据出不出境、存在哪、怎么删                              |
| 部署形态   | 单机 / 多用户 / K8s；有没有多租户概念                     |
| 迁移成本   | 退出时数据与状态能不能带走                               |

### 10.6 架构师答开放题的 5 句固定句式

1. 「先对齐约束：用户是谁、失败代价是什么、现有系统形态是什么——这三件事决定形态。」
2. 「我的默认选择是 X 而不是 Y，因为 Z；如果 A 不成立，我会换成 B。」
3. 「这个方案最大的风险在第 N 步（给出失败模式），兜底是……」
4. 「规模翻十倍，最先炸的是……，所以我现在就预留……接口。」
5. 「这块我没有实测数据 / 没读过源码，不下断言，我会用一个小实验或压测验证。」

## 十一、自测：基础 10 题 + 深挖 10 题

### 11.1 基础 10 题（能答上 = 读懂了）

1. OpenClaw 里 sessionKey 决定了什么？哪一类消息必须串行？
2. 为什么说「session 不是记忆」？memory flush 在什么时候发生？
3. OpenClaw 的工具策略、沙箱、elevated 是什么关系？为什么工具策略放在沙箱之前？
4. 主动检查任务（原 Heartbeat）和隔离的定时任务有什么区别？各适合什么场景？
5. OpenHands 为什么说 Agent 是「无状态」的？那状态在哪？
6. OpenHands 的 `Condensation` 事件里有什么？为什么被压缩掉的事件还留在日志里？
7. OpenHands 的确认模式如何做到「暂停之后接着跑」？
8. LangGraph 的 checkpoint 什么时候落盘？节点中途崩溃时从哪重跑？
9. LangGraph 里为什么 interrupt 之前的副作用必须幂等？
10. 什么场景不需要 LangGraph？举一个反例说明。

### 11.2 基础 10 题参考答案要点

| 题  | 要点                                                                                                              |
| -- | --------------------------------------------------------------------------------------------------------------- |
| 1  | 决定哪些消息串行、哪些能并行、怎么避免串线；同一个 sessionKey 的消息串行（lane / queue），不同 key 并行                                              |
| 2  | session 是工作交互历史，长期记忆是工作区 Markdown；flush 在「距压缩阈值还差 softThresholdTokens（默认 4000）」时触发一轮静默对话，用私有对话副本、默认开启           |
| 3  | 策略最先且逐层收紧；沙箱管执行环境（Docker、无网、只读根）；elevated 是显式逃生舱。策略先于沙箱，因为沙箱化不能把上层拒掉的工具「解禁」                                     |
| 4  | 两者现在都是自动化任务：主动检查跑在主会话、默认每 30 分钟、等空闲、投递 owner 私聊、没事回 `NO_REPLY`（持续关注）；隔离定时任务每次新 sessionId、按 cron 表达式（精确时间 / 后台活） |
| 5  | Agent 只按事件历史推理、产出新事件；状态在 ConversationState + EventLog，靠重放事件得到给模型的视图                                             |
| 6  | `forgotten_event_ids`、`summary`、`summary_offset`；旧事件留在日志里所以还能重放 / 审计 / 调试，只是在 LLM 视图里被过滤                        |
| 7  | 高风险动作先不执行，状态置 `WAITING_FOR_CONFIRMATION` 并 return；批准后动作成为 pending，下一个 step 第一步先执行它                              |
| 8  | 每个超步边界落快照，节点函数中途不落；节点中途崩 → 这个超步内的节点从头重跑（节点内可用 task 恢复已完成的子步骤）                                                   |
| 9  | resume 时节点从函数开头重新执行，interrupt 之前的代码会再跑一遍，所以写库 / 发请求必须幂等                                                         |
| 10 | 单 Agent、单循环、无中断无并行时：写 while + 工具表更简单直接                                                                          |

### 11.3 深挖 10 题（能扛追问 = 能面架构师）

1. OpenClaw 单 Gateway 多实例化，哪三样东西要先外置？为什么不是先换 LLM？
2. prompt 注入成功之后，OpenClaw 还剩哪几道防线？各在什么条件下失效？
3. 主动检查默认 30 分钟，20 个 agent 挂一天跑多少轮主会话？成本怎么压？
4. OpenHands 的 Condenser 不删日志，日志会怎么爆？你会加什么？
5. 事件日志不可变，遇上「删除用户数据」你怎么办？
6. OpenHands 用 LLM 给命令打风险分，被对抗样本骗过时，真正的硬边界是什么？
7. LangGraph 的 checkpointer 能不能防两个 worker 同跑一个 thread_id？为什么？你怎么办？
8. state 里 messages 越滚越大，checkpoint 的写入成本怎么算？优化手段按代价从低到高怎么排？
9. interrupt 重跑在支付场景会出什么事？最便宜的修法是什么？
10. 三个项目里哪三组机制其实在解决同一个问题？举出来并说清共同点。

### 11.4 深挖 10 题参考答案要点

| 题  | 要点                                                                                                                                                                                 |
| -- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | 会话存储、lane / queue 串行、渠道连接；单点在「状态与串行在本地」，不在推理能力，换 LLM 不解决问题                                                                                                                         |
| 2  | 工具策略、沙箱、审批、身份边界；失效条件：策略过宽、网络没关或镜像带密钥、审批疲劳与信息不全、identityLinks 配错、记忆投毒                                                                                                               |
| 3  | 48 轮 / 天 / agent × 20 = 960 轮 / 天；没事回 `NO_REPLY`、隔离 / 轻上下文执行、检查清单只留值得主动说的事、事件驱动优先、日预算配额                                                                                            |
| 4  | Condenser 只改 View，日志按事件数线性涨；加快照 + 冷热分层 + 大结果外置引用 + TTL                                                                                                                             |
| 5  | 物理删会破坏重放一致性；crypto-shredding（删密钥）或追加删除事件 + 投影脱敏，审计留脱敏视图                                                                                                                            |
| 6  | 沙箱 + 工具能力白名单 + 默认确认 / 确定性规则；LLM 评分只是降噪器，不是边界                                                                                                                                       |
| 7  | 不能；checkpointer 只管存取，官方未承诺并发互斥；按 thread 锁 / 租约 / 单写者分区或平台层串行化                                                                                                                      |
| 8  | 写入 ≈ 超步数 × state 大小，随步数 O(N²)；优化：state 放 handle → 限历史版本 → DeltaChannel（≥1.2 beta）→ durability 降级 → 压缩 messages                                                                     |
| 9  | 支付会执行两次；最便宜：把副作用挪到 interrupt 之后（先问后做），再加幂等键 / upsert                                                                                                                               |
| 10 | 三组：① 同会话单写者：OpenClaw sessionKey 串行 = OpenHands FIFO 锁 = LangGraph 外部 thread 锁；② 压缩留痕：OpenHands Condensation = TradingAgents 指针裁剪 = LangGraph state 瘦身；③ 持久化恢复：事件重放 = checkpoint 续跑 |

## 十二、够用的判据：学习时盯住这五条

读完这三个项目不等于能面资深 / 架构师。资深工程师面试看「做对、做深、修得好」，架构师面试看「选对、定边界、算清账、带得动」——落到可检验的动作，就是下面五条。每条都能自测，过不了的那条就是接下来要补的。

| # | 判据（能过才算够）                                                  | 怎么自测                                          | 对应本文章节                                        | 常见缺口             |
| - | ---------------------------------------------------------- | --------------------------------------------- | --------------------------------------------- | ---------------- |
| 1 | 白板 30 分钟画出一个多租户 Agent 系统，扛住 10 个追问（隔离、成本、失败恢复、权限、评测）       | 限时 30 分钟，只画分层 + 数据流 + 失败路径，讲完录音回听             | 10.2、10.6、第八章                                 | 缺限时演练：读会 ≠ 当场画得出 |
| 2 | 脱口说出 TradingAgents 的 5 个关键数字（步数上限、token 预算、并行上限、单次成本、评测覆盖） | 不看文档，30 秒说完，并说出每个数字是实测还是估算                    | 6.3、7.2 Q1、第九章估算式                             | 缺实测数字；估算要标口径     |
| 3 | 讲出 3 个自己踩过的失败案例与修复过程                                       | 每个 60 秒：现象 → 根因 → 修复 → 怎么防回归                  | 第七章深挖的答法                                      | 缺真实案例，别拿别人的项目凑   |
| 4 | 任意给两个方案，能说「选 X 不选 Y，因为 Z；如果 A 不成立就换 B」                     | 抽 3 对（事件溯源 vs 快照、审批 vs 直接执行、单体 vs 路由），各说 60 秒 | 各章「取舍」节、10.6 句式                               | 缺口头练习：心里懂、嘴上说不清  |
| 5 | 不查资料手写一个含工具调用、超时、重试、上限的 loop                               | 白纸或编辑器，30 分钟内跑通一个假 LLM 的最小闭环                  | 1.1 骨架、4.3 step 流程、5.5 interrupt 语义、13.1–13.2 | 缺手写：读代码不等于写得出    |

学习时怎么用这张表：

- [ ] 每读完一章，回来对一次：这章能帮我过哪条判据？
- [ ] 标「缺」的三条（限时演练、实测数字、手写 loop）只能在自己的项目上补，读文档补不了。
- [ ] 面试前一周只做五件事：两条白板题、一组数字、三个失败案例、三对取舍、一遍手写 loop。

## 十三、六个没讲透的难点：模型层、工具失败、上下文、子 Agent、失效定位、评测

前十二章讲的是「框架长什么样、什么时候坏、翻十倍怎么办」。这一章往下再挖一层——框架之下、每个 Agent 都绕不开、面试又最爱问的工程难点。13.1–13.3 各展开一个（模型调用层、工具失败的六种形状、评测与可观测），13.4 把另外三个（多 Agent 隔离、上下文预算、失效定位）合成一张表，先当结论用，要细看再单独展开。

### 13.1 模型调用层：一次 llm() 调用里的五个旋钮

**一句话**：`resp = llm(ctx, tools=...)` 不是黑盒——前缀怎么排、工具给几个、流式怎么收、校验错了怎么办、挂了退回谁，五个决定每个都花 token 或准确率。

**（1）前缀布局与缓存：压缩和缓存共用同一条前缀**

![模型调用的前缀布局：命中区、追加区、被压缩改写的段](llm-call-knobs.svg)

| 项     | 口径（Anthropic prompt caching 文档，2026-12）                                          |
| ----- | -------------------------------------------------------------------------------- |
| 断点    | 最多 4 个；自动缓存落在「最后可缓存块」，显式断点放在指定块上                                                 |
| 最小可缓存 | 512 / 1,024 / 2,048 / 4,096 token，视模型而定；不够就不缓存、也不报错（两个 cache token 计数都为 0）       |
| TTL   | 默认 5 分钟，每次命中免费续期；可选 1 小时（写价更高）                                                   |
| 倍率    | 读 0.1×（部分新模型 0.05× / 0.025×）；写 1.25×（5 分钟）/ 2×（1 小时）                             |
| 顺序    | tools → system → messages；改 tools 整条作废；改 system 则 system 之后作废；只追加 messages 前缀仍命中 |
| 回看窗口  | 没匹配时最多往前回看 20 个位置（断点算第 1 个；连续 tool_use / tool_result 各算 1 个）                     |

三条对 Agent 结构的直接约束：

1. **system 里别放会变的东西**（时间戳、会话 id、随机问候）：它们在消息最前面，每轮变一次，整个前缀永远 miss。动态信息放最后一条消息。
2. **工具列表在会话中途别增删**：tools 一变，tools / system / messages 全部失效。会话启动时冻结，或用厂商给的「会话中途注入」办法（Anthropic 文档给了 mid-conversation system message 与 tool_addition beta 的绕法，并注明 Claude Sonnet 5 不支持）。
3. **压缩不是免费的**（上图②）：改写 messages 前缀，断点之后整段缓存作废，改写段要按 1.25× 重写。算账（推演）：前缀 50k 历史、读 0.1× 时每轮约 5k 等效 token；压成 5k 摘要后，压缩那轮要约 6.25k 等效（写），之后每轮约 0.5k——压完还要跑 ≥2 轮就摊回来，压完就结束等于白付。这只算提示侧等效 token，不含输出。所以 OpenClaw 的「空闲摘要」（会话够长、缓存还热时提前压）不是顺手做的：它把压缩挪到了「后面还有轮次」的位置。

**（2）工具定义本身是 token 和准确率的双重成本**

| 事实                   | 数值 / 口径                                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工具定义计入输入 token、按输入计费 | OpenAI：函数注入系统消息，计入上下文并按输入 token 计费；Anthropic：tools 参数、tool_use、tool_result 都算输入 token                                                                                                                 |
| 工具调用额外系统提示           | Anthropic 各模型 286–675 token（auto / none 时）：Opus 5.5 / Sonnet 5.5 / Haiku 5.5 为 286，Sonnet 5 为 354，Opus 4.7 为 675                                                                                      |
| 工具多了选不准              | Anthropic：可用工具超过 30–50 个后选对工具的能力下降；OpenAI 软建议：一轮开始可用函数 < 20 个                                                                                                                                         |
| 多 MCP 的现实体量          | GitHub + Slack + Sentry + Grafana + Splunk 约 55k token 的工具定义，「还没干活」就花掉                                                                                                                                |
| 延迟加载                 | Anthropic tool search：工具标 `defer_loading: true`，模型搜出 3–5 个再展开，官方称通常减少 85%+；OpenAI 的 tool_search / defer_loading 仅 gpt-5.4+ 支持；Anthropic 建议 ≥10 个工具或定义 > 10k token 时启用，最常用的 3–5 个不延迟，MCP toolset 可整组延迟 |

一句判断：**OpenClaw 的一行技能索引、OpenHands 按 MCP inputSchema 懒生成、TradingAgents 的 brief 上限，跟厂商的 tool search 是同一个原则——先给目录，按需给全文。** 差别只是延迟加载这一层，现在厂商 API 原生做了。

**（3）流式与工具调用：参数是分片到达的**

- 工具入参在流里是增量 JSON 片段（OpenAI 的 `arguments` 增量、Anthropic 的 `input_json_delta`），半截 JSON 不可解析；并行调用时多个工具的片段交错到达，要按 index / block 分桶拼完再解析。
- 取舍：流式换来首字延迟与可打断，代价是状态机变复杂（半截调用、断流重试、用户中途打断）；非流式简单但所有答案等到整轮结束。常见折中：模型输出的文字流式给 UI，工具调用收齐、校验通过再执行——因为工具执行有副作用。
- 推演：用户中途打断要定义「已产生的副作用怎么办」，这跟 5.5 节 interrupt 重跑是同一道题。

**（4）结构化输出只管「像」，不管「对」**

- 两家都有 strict 模式（Anthropic：`strict: true`；OpenAI：`strict: true` + required 列全 + `additionalProperties: false`）保证调用符合 schema。
- schema 合法 ≠ 业务合法：`amount: -1`、`order_id` 全零都合法。应用层仍要 safeParse + 业务校验（TradingAgents 已有）。
- 校验失败时把校验器的错误原样回填给模型（跟 13.2 的第 ① 种形状同一条路），比原样重试有效。

**（5）并行调用与降级链**

- 并行：OpenAI 一次响应可有多个 call，**每个都要回结果**；Anthropic 每个 tool_use 必须紧跟一个 tool_result，失败也回（`is_error: true`），格式不对直接 400；不想要并行可 `disable_parallel_tool_use`。这就是为什么 OpenHands 默认并发 1（4.5 节）——并行开不开、怎么合并，取决于厂商协议与工具语义。
- 降级链（推演）：主模型超时 / 5xx → 有限重试 → 同族备用模型（同 schema）→ 降级为「只答不调工具」→ 明确失败。关键：降级后把「这次是谁答的」写进 trace，否则排查像鬼故事。

> **60 秒口述**：模型调用层就五个旋钮：前缀怎么排（缓存命中靠它，system 别放会变的东西、工具中途别增删）、工具给几个（定义本身就是 token，超过 30–50 个还选不准，多的用延迟加载）、流式怎么收（工具参数是分片 JSON，收齐再执行）、校验错了怎么办（strict 保证形似，业务校验还得自己来）、挂了退回谁（降级链要记进 trace）。压缩和缓存共用一条前缀——压缩改写历史，缓存就失效，这是「什么时候压」要算的账。

### 13.2 工具失败：六种形状，六种回填

![工具失败的六种形状与对应回填](tool-failure-shapes.svg)

**一句话**：错误是给模型看的「数据」，不是异常堆栈——先分型，再选「回填让模型改参 / 代码重试 / 直接停」；重试次数与总时限由代码定，不由模型定。

四条来自官方文档的硬口径：

- **模型可能再调一次**：Anthropic 文档写明客户端工具失败时用 `tool_result` + `is_error: true` 回传，并提醒「Claude 可能用新的 tool_use 再调一次，所以要限制循环里的重试次数」。
- **每个调用都要有结果**：一次响应多调用时每个都要回；无返回值的工具也要回字符串（OpenAI：成功 "success"、失败 "failure"），不能回空。
- **失败格式由应用定**：OpenAI 的 `function_call_output.output` 是字符串，格式（JSON / 错误码 / 纯文本）由你定，模型自行解释——这一段就是你的设计空间。
- **工具结果是不可信输入**：Anthropic 文档把工具结果列为外部不可控内容（网页、邮件、上传文件、第三方 API），可能夹带指令（indirect prompt injection），应留在 tool_result 里当不可信数据处理。

三条硬规则：

1. **错误消息短、可操作**：什么失败、为什么、下一步试什么；堆栈与密钥进 trace、不回填（回填了既泄漏又浪费 token）。
2. **重试纪律写在代码里**：瞬时失败由代码退避重试（只对幂等的），不要让模型为网络抖动浪费一轮上下文；永久失败明确标 `retryable: false`，免得模型换着参数反复撞墙。整个任务再加一层 deadline 与最大调用数（OpenAI 文档建议）。
3. **回填要带「类型」**：可重试 / 不可重试 / 需改参数 / 需人介入——模型下一轮才知道是改参、换路还是停。

对照 TradingAgents：入参 / 出参 safeParse 覆盖 ①，指针化长结果覆盖 ⑤，连续 parallelSafe 才并发是并行的纪律；缺的主要是 ②（代码层重试）和 ③（给错误分型）——这两样恰好是 13.3 的评测能量出来的。

### 13.3 评测与可观测：怎么证明它变好了

![评测三层：单工具层、单步层、端到端任务层](eval-three-layers.svg)

**一句话**：评测评的是「终态对不对、稳不稳、花了多少」，不是「工具是不是按我写的顺序调的」；能不能上线看最上层，出没出问题看下层。

| 指标            | 定义                                                 | 层       |
| ------------- | -------------------------------------------------- | ------- |
| 任务成功率         | 终态断言通过的比例（库里的状态 / 文件内容 / 回复满足 rubric）              | L3      |
| pass^k        | 同一任务跑 k 次**全部**成功的比例；k=1 是成功率，k>1 测一致性（τ-bench 提出） | L3      |
| 平均步数 / 工具调用数  | 达成任务花了几步；步数突然涨常是先兆                                 | L2 / L3 |
| 错调率 / 冗余调用率   | 选了不该选的工具、重复调同一个工具                                  | L1 / L2 |
| 单任务成本         | token 分项（输入 / 输出 / 缓存读 / 缓存写）× 单价                  | L2 / L3 |
| 恢复成功率         | 中途崩溃 / 中断后能接着完成的比例                                 | L3      |
| HITL 触发率与误触发率 | 多少任务要人介入、其中多少本不需要                                  | L3      |

- **评结果，不评路径**：断言终态（订单状态、文件内容、回复里的关键事实），不要断言「第 3 步必须调 search」。路径只用来诊断；锁死路径的评测改一次提示就全红，等于没有评测。
- **评测集怎么长出来**：从真实 trace 抽 50–100 条（成功、失败、边界都放）→ 标期望终态 → 线上失败样本当天进回归集 → 每次改 prompt / 工具 / 模型版本跑一遍，P0 全过才放。大而全不如小而稳。
- **LLM-as-judge 的四个已知偏差**（公开研究口径，如 MT-Bench 等）：位置偏差（先出现的更好）、冗长偏差（更长 = 更好）、自我偏好（偏好同族模型的输出）、复杂推理上的局限。校准办法：成对比较时交换顺序取一致；rubric 写到可判定（「是否给了具体金额并说明依据」而不是「答得好不好」）；抽 20–50 条人工标注对一致性；judge 与被评模型尽量不同族。
- **可观测的三个用途**：排障（trace 定位到哪层）、成本（token 分项、缓存命中率）、评测样本回流（失败 trace → 回归集）。trace 必备字段见上图底部。

落回你自己：TradingAgents 目前 0 测试、EVALS 未实现。面试被问就直说：「这是 P0，我先做了 X 没做它的原因是 Y；最低配的评测是 30–50 条端到端用例 + 每次改提示跑一遍 + 成本看板。」——诚实加方案，比假装做过强得多。

### 13.4 另外三个难点：一张表先记住

| 难点                   | 核心问题                          | 一句话结论                                                                              | 展开时的三个要点                                                                                                                                                                                        |
| -------------------- | ----------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 多 Agent / 子 Agent 隔离 | 隔离上下文省了什么、丢了什么？               | 买的是「不污染 + 可并行 + 权限可收窄」，付的是「信息丢失 + 重复探索 + 成本叠加」；单链任务别拆                              | ① 收益：主上下文只进结构化结论；子任务可并行、可用便宜模型、只给最小工具集（OpenHands TaskToolSet 就是独立对话）② 代价：子 Agent 看不到主对话里的隐含约束，brief 要写清对象、边界、输出格式；回传是结构化摘要而非整段对话；失败要能单独重试 ③ 三个别拆的信号：任务是一条直线、步数 < 10、子结果强依赖主上下文                  |
| 上下文预算分配              | 系统提示、工具、记忆、历史、工具结果各占多少，超了先砍谁？ | 先把预算表定死：系统 + 工具是固定额，记忆索引一行 / 条，历史与工具结果分剩下的；超了按「旧工具结果 → 旧历史 → 摘要 → 系统提示与用户原话不动」的次序砍 | ① 顺序即策略：最不可再生的（用户原话、当前目标）最后动 ② 大结果永远外置：截断 + 指针 + 分页读（TradingAgents 已有）③ 压缩阈值是总预算的函数（如 OpenClaw 的 min(窗口 85%, 窗口 − 输出预留)），别拍一个 80% 了事                                                            |
| 失效五层定位               | Agent 挂了，怎么 3 分钟里知道是哪层？       | 先分层再排障：模型层 → 工具层 → 编排层 → 外部依赖 → 对抗层；每层有症状、看哪条 trace 字段、兜底是什么                       | ① 模型层：格式错 / 不调工具 / 绕圈 / 拒答 → 看原始响应与 stop_reason ② 工具层：超时、参数错、结果过大 → 看工具段状态与校验错误 ③ 编排层：死循环、状态损坏、恢复重跑错 → 看步数上限、checkpoint、重放一致性 ④ 外部依赖：限流、5xx、配额 → 看 429/50x 与退避日志 ⑤ 对抗层：指令注入、记忆投毒 → 看工具结果来源与权限日志 |

这三行先当面试结论用；哪一行需要再深一层，后续单独展开。


## 附：出处与版本注记

| 资料 | 口径 | 备注 |
|---|---|---|
| docs.openclaw.ai（gateway / session / memory / memory-search / compaction / skills / sandbox / heartbeat 迁移 / automations 各页） | 2026-12 访问 | 默认值（18789、debounce 2000ms、每 30 分钟主动检查、memoryFlush softThresholdTokens 4000、keepRecentTokens 20000、checkpoint 预算 6000、压缩阈值 min(85%, 窗口 − 输出预留)）出自官方文档。注：Heartbeat 已迁移为普通自动化任务，3.7 节按迁移后口径；旧版「HEARTBEAT_OK / 600 秒超时 / lightContext」等说法已删除 |
| docs.openhands.dev（sdk/arch：overview、agent、conversation、events、condenser、tool-system；guides：parallel-tool-execution） | 2026-12 访问 | 默认值（max_size 120、keep_first 4、tool_concurrency_limit 1 等）出自官方文档 |
| docs.langchain.com（LangGraph graph-api、checkpointers、interrupt / Command） | 2026-12 访问 | 默认值 10,007 适用于 1.1.4+，1.0.6–1.1.3 为 10,000 |
| docs.langchain.com（checkpointers） | 2026-12 访问 | 官方原话：默认每个超步把每个 channel 的完整值写入 checkpoint；DeltaChannel 需 langgraph ≥ 1.2 且为 beta；durability 三档 exit / async / sync（该页未写默认值） |
| docs.anthropic.com（prompt caching、tool use overview、handle tool calls、tool search tool） | 2026-12 访问 | 缓存：断点最多 4 个、最小可缓存 512–4096 token（视模型）、TTL 5 分钟默认 / 1 小时可选、读 0.1×（部分模型 0.05× / 0.025×）、写 1.25× / 2×、回看窗口 20 个位置。工具：使用系统提示额外 286–675 token（视模型）；可用工具 > 30–50 个准确率下降；多 MCP 场景约 55k token、tool search 官方称省 85%+ 且默认加载 3–5 个；`is_error`、「模型可能再调一次要限重试」、「工具结果当不可信内容」出自 handle tool calls |
| platform.openai.com（function calling） | 2026-12 访问 | 一轮开始可用函数 < 20 个为软建议；工具定义计入上下文并按输入 token 计费；tool_search / defer_loading 仅 gpt-5.4+；`max_tool_calls` 只管内置工具，自定义函数跨轮上限由应用层强制；无返回值工具回 "success"/"failure" |
| 评测相关（τ-bench 的 pass^k、MT-Bench 的 LLM-as-judge 偏差） | 公开论文口径 | 13.3 的 pass^k 定义与 judge 偏差列表来自公开研究，不是厂商产品文档；具体数值以论文为准 |
| 第三方源码拆解（OpenHands / LangGraph / OpenClaw 生态文章） | 2025–2026 公开资料 | 只用于交叉印证，与官方文档冲突处一律以官方为准 |

注意口径：第七～十章与第十三章里标「推演」「判断」的段落属于架构推理（规模估算、失效分析、多实例改造方案），不是三个开源项目的官方实现承诺。面试时也要这样区分说——「官方做了 A；B 是我判断要补的」，这是加分项而不是减分项。
