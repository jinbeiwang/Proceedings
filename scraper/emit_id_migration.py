"""一次性迁移表生成:旧 PHUSE id -> 新 PHUSE id,写出 site/data/id_migration.json。

背景:
  build-core 把 PHUSE id 从 {conference}-{paper_code}(如 PHUSE-EU-AD01)改成
  PHUSE-{AREA}-{YEAR}-{EVENT}-{CODE}(如 PHUSE-EU-2023-CONNECT-AD01)。
  浏览器收藏夹里存的是旧 id,前端启动时用本表一次性迁移。

流程:
  1. 用 `git show HEAD:site/data/papers.json` 读旧数据(读不到直接失败退出);
  2. 用工作区 site/data/papers.json 读新数据;
  3. 按 (conference, year, pdf_url, paper_code) 匹配旧/新 PHUSE 记录;
  4. 任一条未命中或歧义 -> 打印明细并以非零码退出;
  5. 写出 {"version":1,"map":{"<旧 id>":"<新 id>",...}} 紧凑单行 JSON
     (sort_keys、无末尾换行)。

幂等:目标字节与磁盘一致时跳过写盘(连 mtime 都不变)。

用法:
  python scraper/emit_id_migration.py
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAPERS = ROOT / "site" / "data" / "papers.json"
OUT = ROOT / "site" / "data" / "id_migration.json"
HEAD_PATH = "site/data/papers.json"
EXPECTED_OLD = 4003


def load_old_papers() -> list[dict]:
    """从 git HEAD 读旧版 papers.json;读不到时报错退出,绝不产出空映射。"""
    proc = subprocess.run(
        ["git", "show", f"HEAD:{HEAD_PATH}"],
        cwd=ROOT, capture_output=True,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr.decode("utf-8", "replace"))
        raise SystemExit(f"无法读取 HEAD:{HEAD_PATH}")
    if not proc.stdout.strip():
        raise SystemExit(f"HEAD:{HEAD_PATH} 内容为空")
    return json.loads(proc.stdout.decode("utf-8"))


def is_phuse(rec: dict) -> bool:
    return str(rec.get("conference", "")).lower().startswith("phuse")


def key_of(rec: dict) -> tuple:
    return (rec.get("conference", ""), rec.get("year"),
            rec.get("pdf_url", ""), rec.get("paper_code", ""))


def main() -> int:
    old_papers = load_old_papers()
    new_papers = json.loads(PAPERS.read_text(encoding="utf-8"))

    new_index: dict[tuple, list[str]] = {}
    for rec in new_papers:
        if is_phuse(rec):
            new_index.setdefault(key_of(rec), []).append(rec["id"])

    old_phuse = [rec for rec in old_papers if is_phuse(rec)]
    mapping: dict[str, str] = {}
    missing: list[str] = []
    ambiguous: list[str] = []
    for rec in old_phuse:
        ids = new_index.get(key_of(rec), [])
        if len(ids) == 1:
            mapping[rec["id"]] = ids[0]
        elif not ids:
            missing.append(f"未命中 {rec['id']} key={key_of(rec)}")
        else:
            ambiguous.append(f"歧义 {rec['id']} -> {ids}")

    print(f"旧 PHUSE 记录: {len(old_phuse)}")
    print(f"命中: {len(mapping)}")
    print(f"未命中: {len(missing)}")
    print(f"歧义: {len(ambiguous)}")
    print(f"映射条数: {len(mapping)}")
    for line in missing[:50]:
        print("  " + line)
    for line in ambiguous[:50]:
        print("  " + line)

    if missing or ambiguous:
        print("存在未命中/歧义记录,拒绝写出映射表", file=sys.stderr)
        return 1
    if len(old_phuse) != EXPECTED_OLD or len(mapping) != EXPECTED_OLD:
        print(f"断言失败: 期望 {EXPECTED_OLD} 条,"
              f"实际 旧={len(old_phuse)} 映射={len(mapping)}", file=sys.stderr)
        return 1

    data = json.dumps(
        {"version": 1, "map": mapping},
        ensure_ascii=False, separators=(",", ":"), sort_keys=True,
    ).encode("utf-8")
    if OUT.exists() and OUT.read_bytes() == data:
        print(f"字节无变化(已是目标状态),跳过写盘: {OUT}")
        return 0
    OUT.write_bytes(data)
    print(f"已写出 {OUT}: {len(data)} 字节")
    return 0


if __name__ == "__main__":
    sys.exit(main())
