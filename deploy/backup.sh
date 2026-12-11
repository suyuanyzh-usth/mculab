#!/bin/sh
# deploy/backup.sh —— 单位服务器每日数据备份
#
# 做两件事：
#   ① 完整数据库热备份到 data/backups/（VACUUM INTO 保证一致性），保留 14 天；
#   ② 生成轻量快照（学生/提交/成绩等，剔除大体积录制帧）上传云平台留档一份。
#
# 安装（只需一次）：
#   crontab -e
#   # 每天 02:30 备份
#   30 2 * * * /bin/sh $HOME/mculab/deploy/backup.sh >> $HOME/mculab/data/backup.log 2>&1
#
# 手动跑一次：  sh ~/mculab/deploy/backup.sh
set -e
cd "$(dirname "$0")/.."

# ---- Node 版本探测：系统 node 可能是 v12（Ubuntu 自带），而 node:sqlite 需要 22.5+ ----
# 优先用服务同款 node（systemd 的 ExecStart 里那个），其次自动探测常见位置。
NODE_CANDIDATES="/home/ubuntu/node22/bin/node /usr/local/bin/node /opt/node/bin/node"
if [ -x "$HOME/node22/bin/node" ]; then NODE_CANDIDATES="$HOME/node22/bin/node $NODE_CANDIDATES"; fi
NODE=$(command -v node 2>/dev/null || true)
for c in $NODE_CANDIDATES; do
  if [ -x "$c" ] && "$c" -e 'require("node:sqlite")' >/dev/null 2>&1; then NODE="$c"; break; fi
done
if ! "$NODE" -e 'require("node:sqlite")' >/dev/null 2>&1; then
  echo "[$(date '+%F %T')] 错误：找不到支持 node:sqlite 的 Node（需要 22.5+）。"
  echo "  请检查：systemctl cat mculab | grep ExecStart，或设置 NODE_BIN 环境变量。"
  exit 1
fi
echo "[$(date '+%F %T')] 使用 Node：$NODE ($("$NODE" -v))"

TS=$(date +%Y%m%d-%H%M)
mkdir -p data/backups

# ① 完整库热备份
TS="$TS" "$NODE" -e '
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("data/mculab.db");
db.exec("VACUUM INTO \x27data/backups/mculab-" + process.env.TS + ".db\x27");
' 2>/dev/null
gzip -f "data/backups/mculab-$TS.db"
echo "[$(date '+%F %T')] 完整备份完成: data/backups/mculab-$TS.db.gz ($(du -h "data/backups/mculab-$TS.db.gz" | cut -f1))"

# 保留 14 天
find data/backups -name 'mculab-*.db.gz' -mtime +14 -delete 2>/dev/null || true

# ② 轻量快照上传云平台（需先按 deploy/README-备份.md 配置 data/.backup-cred）
if [ -f data/.backup-cred ]; then
  "$NODE" deploy/upload-snapshot.mjs "$TS" || echo "[$(date '+%F %T')] 快照上传失败（不影响本地备份）"
else
  echo "[$(date '+%F %T')] 未配置 data/.backup-cred，跳过云平台上传"
fi
