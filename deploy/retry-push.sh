#!/usr/bin/env bash
# retry-push.sh — 带重试的 git push（GitHub 在国内常返回 502 / Empty reply / schannel 错误）
# 由 .git/hooks/post-commit 自动调用，也可手动运行：bash deploy/retry-push.sh
# 逻辑：检查是否有未推送提交 → 有则最多重试 8 次（间隔递增）→ 成功写日志，失败明确报错。
set -u
cd "$(dirname "$0")/.." || exit 1

LOG=data/push.log
AHEAD=$(git rev-list --count origin/main..HEAD 2>/dev/null || echo "?")
if [ "$AHEAD" = "0" ]; then
  exit 0   # 无待推送提交，静默退出
fi

echo "$(date '+%F %T') 待推送 $AHEAD 个提交，开始重试推送..." >> "$LOG" 2>/dev/null || true
for i in 1 2 3 4 5 6 7 8; do
  if git push origin main >/dev/null 2>&1; then
    echo "$(date '+%F %T') 推送成功（第 $i 次尝试）" >> "$LOG" 2>/dev/null || true
    exit 0
  fi
  # 退避：1,2,3,4,5,6,7 秒
  sleep "$i"
done
echo "$(date '+%F %T') 推送失败：8 次重试均失败，请手动 bash deploy/retry-push.sh" >> "$LOG" 2>/dev/null || true
# 推送失败不阻塞本地 commit（网络问题与 commit 解耦），但日志明确记录，便于追责
exit 0
