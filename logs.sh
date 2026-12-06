#!/usr/bin/env bash
# 只写执行轨迹日志，不推送飞书。
#
# 平时用 `./start.sh -p "..."` 就够了：它既写日志也推飞书。
# 这个脚本用于"只想看轨迹、不想打扰群里"的场合。
#
# 用法：
#   ./logs.sh "分析 QQQ 最近走势"
#   ./logs.sh --dir /tmp/trace "分析 QQQ"
#
# 日志内容：每个 agent（主/子）的启动与耗时、每次工具调用的参数与结果、token 用量。
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "缺少 .env" >&2
  exit 1
fi

# 只导出有值的项（同 start.sh）
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    '' | '#'*) continue ;;
  esac
  key=${line%%=*}
  value=${line#*=}
  value=${value%\"}; value=${value#\"}
  value=${value%\'}; value=${value#\'}
  if [ -n "$value" ]; then
    export "$key=$value"
  fi
done < .env

exec ./node_modules/.bin/bun scripts/trace-log.ts "$@"
