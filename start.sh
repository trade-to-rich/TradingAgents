#!/usr/bin/env bash
# 启动 TradingAgents：读 .env 后运行，不必每次手动 export。
#
# 用法：
#   ./start.sh                              进交互界面
#   ./start.sh -p "分析 QQQ"                 单次提问：写执行轨迹日志 + 推飞书
#   ./start.sh -p "分析 QQQ" --no-feishu     只写日志，不推飞书
#   ./start.sh -p "分析 QQQ" --no-log       只推飞书，不写日志
#
# 空值的行会被跳过，不导出成空变量 —— 有些程序把"已设置但为空"当成配置错误。
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "缺少 .env，请先 cp .env.example .env 并填入凭证" >&2
  exit 1
fi

# 逐行读，只导出有值的项；跳过注释和空行。
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    '' | '#'*) continue ;;
  esac
  key=${line%%=*}
  value=${line#*=}
  # 去掉可能存在的引号
  value=${value%\"}
  value=${value#\"}
  value=${value%\'}
  value=${value#\'}
  if [ -n "$value" ]; then
    export "$key=$value"
  fi
done < .env

# 启动前检查，缺什么直接说清楚，而不是让程序抛一句难懂的错误。
if [ -z "${DEEPSEEK_API_KEY:-}" ]; then
  echo "未设置 DEEPSEEK_API_KEY：请在 .env 里填入你的 DeepSeek key" >&2
  exit 1
fi
if [ -z "${LONGBRIDGE_APP_KEY:-}" ] || [ -z "${LONGBRIDGE_ACCESS_TOKEN:-}" ]; then
  echo "未设置长桥凭证：请在 .env 里填入 LONGBRIDGE_APP_KEY / _SECRET / _ACCESS_TOKEN" >&2
  exit 1
fi

# 分出 --no-feishu（本地调试用，不推送到群），其余参数原样交给 CLI。
no_feishu=0
no_log=0
args=()
question=""
expect_question=0
for arg in "$@"; do
  case "$arg" in
    --no-feishu) no_feishu=1 ;;
    --no-log) no_log=1 ;;
    *)
      args+=("$arg")
      if [ "$expect_question" = 1 ]; then
        question=$arg
        expect_question=0
      elif [ "$arg" = "-p" ]; then
        expect_question=1
      fi
      ;;
  esac
done

# 只有"单次提问"才走这条：交互界面里每轮都写日志、发群没有意义。
if [ "${#args[@]}" -eq 0 ] || [ -z "$question" ]; then
  exec ./node_modules/.bin/bun src/cli/main.tsx ${args[@]+"${args[@]}"}
fi

# 没配飞书凭证时降级为只写日志，而不是直接跑 CLI（那样连日志都没有）
feishu_args=()
[ "$no_log" = 1 ] && feishu_args+=(--no-log)
if [ "$no_feishu" = 1 ]; then
  feishu_args+=(--no-feishu)
elif [ -z "${FEISHU_APP_ID:-}" ] || [ -z "${FEISHU_APP_SECRET:-}" ] || [ -z "${FEISHU_CHAT_ID:-}" ]; then
  echo "提示：未配置飞书凭证，本次只写日志不推送" >&2
  feishu_args+=(--no-feishu)
fi

exec ./node_modules/.bin/bun scripts/to-feishu.ts ${feishu_args[@]+"${feishu_args[@]}"} "$question"
