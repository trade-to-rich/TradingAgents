#!/usr/bin/env bash
# 跑一次分析并推送到飞书。用法：
#   ./feishu.sh "分析一下 QQQ 最近一周走势"
#   ./feishu.sh              # 不带参数就用默认问题
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
  echo "缺少 .env" >&2
  exit 1
fi

# 只导出有值的项，空值不导出（和 start.sh 一致）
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

if [ -z "${FEISHU_WEBHOOK:-}" ]; then
  echo "未设置 FEISHU_WEBHOOK：请在 .env 里填入飞书群机器人的 Webhook 地址" >&2
  exit 1
fi

exec ./node_modules/.bin/bun scripts/to-feishu.ts "$@"
