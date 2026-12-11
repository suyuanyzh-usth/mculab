#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
tools/roster_match.py —— 学生名单匹配补全（Python 标准库版，不依赖 Node 版本）

与 tools/roster-match.mjs 逻辑完全一致，使用 Python 标准库 sqlite3，
任何带 python3 的机器都能直接跑（服务器 shell 的 node 版本过低时用这个）。

用法：
    python3 tools/roster_match.py --csv 名单.csv            # 预演，只打印报告
    python3 tools/roster_match.py --csv 名单.csv --apply    # 真正写库
    python3 tools/roster_match.py --csv 名单.csv --db data/mculab.db --apply

名单 CSV：每行 `学号,姓名,班级`（逗号或制表符分隔；表头行自动跳过）。
"""
import argparse
import os
import re
import sqlite3
import sys

def norm(x):
    return re.sub(r"\s+", "", str(x or ""))

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True, help="名单 CSV 路径")
    ap.add_argument("--db", default="data/mculab.db", help="SQLite 数据库路径")
    ap.add_argument("--apply", action="store_true", help="真正写库（默认只预演）")
    a = ap.parse_args()

    if not os.path.exists(a.csv):
        print(f"找不到名单文件：{a.csv}"); sys.exit(1)
    if not os.path.exists(a.db):
        print(f"找不到数据库：{a.db}（请在 mculab 目录下运行，或指定 --db）"); sys.exit(1)

    # 读取名单
    roster = []
    with open(a.csv, "r", encoding="utf-8-sig") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            cells = [c.strip() for c in re.split(r"[,\t]", line)]
            if len(cells) < 2:
                continue
            no, name = cells[0], cells[1]
            cls = cells[2] if len(cells) > 2 else ""
            if not re.fullmatch(r"\d{6,}", no):   # 跳过表头/无效行
                continue
            roster.append((no, name, cls))
    print(f"名单解析：{len(roster)} 条（来自 {a.csv}）")

    conn = sqlite3.connect(a.db)
    conn.row_factory = sqlite3.Row
    students = conn.execute("SELECT * FROM users WHERE role='student'").fetchall()
    print(f"平台学生账号：{len(students)} 个")

    by_no, by_name = {}, {}
    for s in students:
        if s["student_no"]:
            by_no.setdefault(norm(s["student_no"]), s)
        if s["name"]:
            by_name.setdefault(norm(s["name"]), []).append(s)

    matched, ambiguous, unmatched, used = [], [], [], set()
    for no, name, cls in roster:
        hit, how = None, ""
        if no and norm(no) in by_no:
            hit, how = by_no[norm(no)], "学号一致"
        if not hit and no:
            hit = next((s for s in students if norm(s["username"]) == norm(no)), None)
            if hit: how = "账号即学号"
        if not hit and no:
            hit = next((s for s in students if norm(no) in norm(s["username"])), None)
            if hit: how = "账号含学号"
        if not hit and name:
            arr = by_name.get(norm(name), [])
            if len(arr) == 1:
                hit, how = arr[0], "姓名一致"
            elif len(arr) > 1:
                ambiguous.append((no, name, [x["username"] for x in arr], "平台内重名"))
                continue
        if not hit and name:
            hit = next((s for s in students if norm(s["username"]) == norm(name)), None)
            if hit: how = "账号即姓名"
        if not hit:
            unmatched.append((no, name, cls)); continue
        if hit["id"] in used:
            ambiguous.append((no, name, [hit["username"]], "同一账号被多行名单命中")); continue
        used.add(hit["id"])
        matched.append((hit, how, no, name, cls))

    from collections import Counter
    dist = Counter(m[1] for m in matched)
    print(f"\n命中 {len(matched)} | 匹配方式 {dict(dist)}")
    if ambiguous:
        print(f"\n需人工确认 {len(ambiguous)}：")
        for no, name, cand, note in ambiguous:
            print(f"  {no} {name} -> {', '.join(cand)}（{note}）")
    if unmatched:
        print(f"\n名单中无对应账号 {len(unmatched)}：")
        for no, name, cls in unmatched:
            print(f"  {no} {name} {cls}")
    rest = [s for s in students if s["id"] not in used]
    if rest:
        names = ", ".join(s["username"] for s in rest[:30])
        print(f"\n平台有但名单无（不动） {len(rest)}：{names}{' …' if len(rest) > 30 else ''}")

    if a.apply:
        n = 0
        for hit, how, no, name, cls in matched:
            conn.execute(
                "UPDATE users SET student_no=?, name=?, class_name=? WHERE id=?",
                (no or hit["student_no"] or "", name or hit["name"] or "", cls or hit["class_name"] or "", hit["id"]),
            )
            n += 1
        conn.commit()
        print(f"\n已写入 {n} 个学生的 学号/姓名/班级（账号与密码未改动）")
        print("学生现在可以用「自己的账号」「学号」或「姓名」登录（密码不变）。")
    else:
        print("\n预演模式：未写库。确认无误后加 --apply 再执行。")
    conn.close()

if __name__ == "__main__":
    main()
