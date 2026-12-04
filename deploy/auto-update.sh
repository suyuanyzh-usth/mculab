#!/usr/bin/env bash
# auto-update.sh — 单位服务器自动跟进 GitHub main 最新代码
# 由 cron 定时调用（见 crontab）：*/10 * * * *
# 逻辑：fetch 远端 → 对比 HEAD 与 origin/main → 有变更才 reset + 重启服务并记日志。
# 安全性：sudoers 仅免密放行 `/usr/bin/systemctl restart mculab` 一条命令。
set -u
cd /home/ubuntu/mculab || exit 1

LOG=data/update.log

# 拉取远端最新（断网/慢网时静默失败，下个周期再试）
if ! git fetch -q origin main; then
  echo "$(date '+%F %T') fetch 失败（网络不可达或远端无响应）" >> "$LOG" 2>/dev/null || true
  exit 0
fi

LOCAL=$(git rev-parse HEAD 2>/dev/null || echo none)
REMOTE=$(git rev-parse origin/main 2>/dev/null || echo none)
if [ "$LOCAL" = "none" ] || [ "$REMOTE" = "none" ]; then
  exit 0
fi

if [ "$LOCAL" != "$REMOTE" ]; then
  # 工作区对齐远端（data/、toolchain/、名单等 git 忽略文件不受影响）
  git reset -q --hard origin/main
  # 重启服务（sudoers 已对这一条免密）
  if sudo -n /usr/bin/systemctl restart mculab 2>/dev/null; then
    echo "$(date '+%F %T') 已更新 ${LOCAL:0:7} -> ${REMOTE:0:7} 并重启服务" >> "$LOG"
  else
    echo "$(date '+%F %T') 代码已更新到 ${REMOTE:0:7}，但重启失败（sudo 免密未配置？）" >> "$LOG"
  fi
fi
# 无变更时静默退出，不写日志
