# 执行轨迹日志

跑一次分析，把**中间发生了什么**写成一份 Markdown。

## 用法

**平时不用管，`./start.sh -p` 会自动写。**

```bash
./start.sh -p "分析 QQQ 最近走势"                # 写日志 + 推飞书（默认）
./start.sh -p "分析 QQQ" --no-feishu             # 只写日志，不推飞书
./start.sh -p "分析 QQQ" --no-log                # 只推飞书，不写日志
./logs.sh "分析 QQQ"                             # 只写日志（不碰飞书）
./logs.sh --dir /tmp/trace "分析 QQQ"            # 换目录
```

日志写到 `logs/` 目录（已在 .gitignore 中），文件名是「时间-问题摘要」，另有 `index.md` 汇总。
单份约 2KB。

## 日志里能看到什么

```text
# 分析一下 QQQ 最近的走势
- 会话 / 轮次 / 总耗时 / token 用量（含推理与缓存读）

## 主 agent：main（deep，deepseek-flash）✓
13:25:29.301 启动 · 耗时 38.0s

## 主 agent 自己调用的工具
- quote QQQ · 1.1s · ✓
- price_history QQQ 1y daily · 1.2s · ✓
- indicators QQQ sma 20/50/200, rsi 14, macd… · 15ms · ✓
- calc ... · 2ms · ❌ Invalid input: expected object, received string

## 子 agent：Equity Research（quick）✓     ← 有委派时会分节列出
14:02:11.020 启动 · 耗时 8.2s · 3 次工具调用

## 汇总
- agent 运行次数：1（主 1 + 子 0）
- 工具调用总数：18
- 失败调用：1 次（calc）
```

**每个工具调用都有**：名字、参数摘要、耗时、成功/失败。

## 关注什么

| 现象 | 说明 |
|---|---|
| 失败调用多 | 数据源缺能力，或模型参数格式错 |
| 同一工具反复失败 | 工具描述没写清用法，或能力确实不支持 |
| 工具调用数 > 20 | 可能在低效试错，看是否有重复调用 |
| 缓存读占比低 | prompt 前缀不稳定，缓存没命中 |

## 实现说明

日志来自 CLI 的 `--json` 事件流（每行一个事件），`scripts/trace-log.ts` 把它重组成人读的轨迹。

**有意丢弃 `model.text.delta` / `model.reasoning.delta`** —— 这些是 token 级增量，一次分析几百上千条，写进日志会把结构全淹掉。要看模型原始输出，直接跑 `--json`。

## 顺带发现的问题（已修）

用日志跑了几次，暴露出四个真实缺陷：

1. **长桥限频 429003**：并发调用必然触发（间隔需 ≥20ms）。已加请求排队，间隔 30ms。
2. **`article` 工具不可用**：只实现了新闻列表，没实现单篇。已补，用摘要填充详情。
3. **`intraday` 小时线不可用**：只实现了日线。已补。
4. **关键词搜新闻报错**：长桥只按标的查。已改为先取列表再本地筛，匹配不到则返回全量。

**失败调用从 6 次降到 1 次**（剩下的 1 次是模型把 calc 参数当字符串传，与数据源无关）。
