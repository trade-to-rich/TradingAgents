# 飞书推送：把分析结果发到飞书群

走**企业自建应用**（不是群机器人 Webhook）。两者区别：应用能私聊、能 @ 人、能读文档，
代价是多一步"换 token"。

## 一次性配置

### 1. 创建企业自建应用

```text
飞书开放平台 https://open.feishu.cn/app → 创建企业自建应用
权限：im:message（发消息）、im:message:send_as_bot
     可选 im:message.group_msg（读群消息，只有要读历史才需要）
发布 → 等管理员审核通过
```

### 2. 把应用拉进群

```text
目标群 → 设置 → 群机器人 → 添加机器人 → 选你建的应用
```

### 3. 拿到群 chat_id

```bash
TOKEN=$(curl -s -X POST 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal' \
  -H 'Content-Type: application/json' \
  -d '{"app_id":"cli_xxx","app_secret":"xxx"}' | grep -o '"tenant_access_token":"[^"]*' | cut -d'"' -f4)

curl -s "https://open.feishu.cn/open-apis/im/v1/chats?page_size=20" \
  -H "Authorization: Bearer $TOKEN"
```

返回里的 `chat_id`（`oc_` 开头）就是要的。

### 4. 填进 `.env`

```bash
FEISHU_APP_ID=cli_xxxxxxxx
FEISHU_APP_SECRET=xxxxxxxx
FEISHU_CHAT_ID=oc_xxxxxxxx
```

### 5. 试一下

```bash
./start.sh -p "QQQ 最近一周走势如何"
```

单次提问（`-p`）会自动把回答推到群里。三种用法：

```bash
./start.sh                              # 交互界面，不推送
./start.sh -p "分析 QQQ"                 # 单次提问 + 推送飞书
./start.sh -p "分析 QQQ" --no-feishu     # 单次提问，只打印不推送（调试用）
./feishu.sh "分析 QQQ"                   # 同上，等价写法
```

## 定时推送（美股收盘后）

美股收盘是北京时间 **次日 05:00（冬令时）或 04:00（夏令时）**。建议 07:00 发。

```bash
crontab -e
```

```cron
0 7 * * 2-6 cd /Users/aurelzhong/trade/TradingAgents && ./start.sh -p "分析 QQQ 昨日走势与今日关注点" >> /tmp/tradingagents-feishu.log 2>&1
```

`2-6` 是周二到周六：美东周一到周五的交易日，对应北京时间的次日早晨。

## 权限说明

| 权限 | 作用 | 必需 |
|---|---|---|
| `im:message` | 发消息 | ✅ |
| `im:message:send_as_bot` | 以机器人身份发 | ✅ |
| `im:message.group_msg` | 读群消息 | 读取历史才需要 |

**只发不读的话，前两个就够。**

## 为什么是脚本而不是工具

两种做法都可行，这里选了脚本：

| | 脚本（本方案） | 做成工具给 agent |
|---|---|---|
| agent 能自己决定发不发 | ❌ | ✅ |
| 定时任务 | ✅ 直接可用 | 要额外调度 |
| 成本 | 固定，跑一次算一次 | 模型可能多调几次 |
| 副作用风险 | 低（只在末尾发一次） | 需要确认闸门 |

**"每天收盘后发一次"本质是定时任务，不是"让 AI 判断何时通知"。**

真需要"发现异动才提醒"时，再加一个 `send_feishu` 工具不迟，两者可并存。

## 常见问题

**`code=230027 Lack of necessary permissions`** → 应用没开对应权限，去开放平台补上并**重新发布**。

**`code=99991663 Invalid access token`** → app_id / app_secret 不对，或应用被停用。

**发不进群** → 应用没被拉进群。群设置 → 群机器人 → 添加。

**消息太长** → 脚本自动按 30000 字符切成多条，标 `(1/3)` 序号。

**`chat_id` 拿不到** → 应用还没进任何群，或没开 `im:chat:readonly` 权限。

**美股休市日** → 会照常发，分析里会说明数据是前一交易日的。
