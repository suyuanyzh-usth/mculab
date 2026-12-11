# 数据备份说明（单位服务器）

学校服务器可能不稳定，本项目提供两层备份。**完整备份在服务器本地，轻量快照上传云平台**。

## 一、服务器本地完整备份（主保障）

脚本：`deploy/backup.sh`——用 `VACUUM INTO` 做一致性热备份，gzip 打包到 `data/backups/`，保留 14 天。

**安装每日定时（只需一次）**：

```sh
crontab -e
# 加入这一行：每天 02:30 备份
30 2 * * * /bin/sh $HOME/mculab/deploy/backup.sh >> $HOME/mculab/data/backup.log 2>&1
```

**手动跑一次**：

```sh
sh ~/mculab/deploy/backup.sh
ls -lh ~/mculab/data/backups/
```

产物示例：`data/backups/mculab-20261211-0230.db.gz`（约 20~40MB）。

**恢复（谨慎）**：

```sh
# 1) 先停服务
sudo systemctl stop mculab
# 2) 把要恢复的备份解压覆盖（先留一份现状）
cp ~/mculab/data/mculab.db ~/mculab/data/mculab.db.before-restore
gunzip -c ~/mculab/data/backups/mculab-20261211-0230.db.gz > ~/mculab/data/mculab.db
rm -f ~/mculab/data/mculab.db-wal ~/mculab/data/mculab.db-shm
# 3) 启动
sudo systemctl start mculab
```

**定期拷走**：学生实验数据是核心资产，建议每月把 `data/backups/` 里最新两份用 scp 拷到个人电脑/移动硬盘：

```sh
# 在个人电脑上执行（把 user 换成服务器登录名）
scp user@10.119.200.59:~/mculab/data/backups/mculab-*.db.gz ./
```

## 二、轻量快照上传云平台（异地留档）

脚本：`deploy/upload-snapshot.mjs`——导出学生账号（不含密码）、提交、成绩、题目、题库为 JSON 快照，
gzip+base64 后上传云平台 `/api/admin/backup/upload`（接口上限 8MB，快照约 1~3MB）。
**刻意剔除**仿真录制帧（几十 MB 的 base64 图像），其余数据完整。

**配置凭据（只做一次）**：

```sh
cat > ~/mculab/data/.backup-cred <<'EOF'
https://mcu-lab-00765.app.workbuddy.host
teacher
<教师密码>
66BKSCXL7J
EOF
chmod 600 ~/mculab/data/.backup-cred
```

配好后 `backup.sh` 每次自动带上快照上传；未配置则只做本地备份。

**在教师端查看/下载云平台上的备份**（登录后）：

- 列表：`GET /api/admin/backups`
- 下载：`GET /api/admin/backup/<文件名>`

## 三、注意事项

1. **Render 免费实例没有持久磁盘**——每次部署/重启会重建，**不适合作为备份仓**；
2. 云平台的静态页面有托管层缓存，新接口可能延迟生效——上传失败时脚本只提示、不影响本地备份；
3. 备份文件含真实学生信息，**不要提交进 Git 仓库**（`data/` 已在 .gitignore 中）。

## 四、灾备恢复（服务器宕机后接管）

有两种恢复方式，任选其一。

**方式 A：新环境离线恢复（推荐）**

```sh
# 1) 新机器上：克隆代码、准备 data/ 目录、配好 data/.backup-cred（见第二节）
# 2) 从云平台拉最近快照并写回本地库
node tools/restore-snapshot.mjs            # 用最新快照（需 Node 22.5+；系统 node 太旧时用
                                           #  /home/ubuntu/node22/bin/node tools/restore-snapshot.mjs）
# 3) 启动服务
```

脚本会先把当前库导出成 `data/backups/pre-offline-restore-*.json.gz`（可回滚），再替换学生与业务数据；
**教师账号保留**，学生账号（含密码）与提交/成绩/题目全部恢复。

**方式 B：在运行中的服务里恢复（教师 API）**

```sh
# 教师 token 调接口，name 传快照文件名，confirm 必须为 RESTORE
curl -X POST https://<地址>/api/admin/restore \
  -H "Content-Type: application/json" -H "x-mculab-token: <token>" \
  -d '{"name":"snapshot-YYYYMMDD-HHMM.json.gz","confirm":"RESTORE"}'
```

**快照不含的内容**：学生仿真录制帧、附件（体积过大）；其余数据完整。
