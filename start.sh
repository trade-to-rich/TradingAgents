#!/usr/bin/env bash
# 启动 TradingAgents：读 .env 后运行，不必每次手动 export。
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

exec ./node_modules/.bin/bun src/cli/main.tsx "$@"
