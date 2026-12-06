"""一次性迁移表生成:历史 PHUSE id -> 新 PHUSE id,写出 site/data/id_migration.json。

历史上有两代 PHUSE id(浏览器收藏夹里可能存着任意一代):
  1. `{conference}-{paper_code}`,如 PHUSE-EU-AD01
     (来自 89b4088,id 不含年份,已被跨年覆盖缺陷污染);
  2. `PHUSE-{AREA}-{YEAR}-{EVENT}-{CODE}`,含年份,但同一 PDF 在 CMS 中
     重复登记、且 CSS 记录被重复归入 phuse-eu/us
     (来自 0630cef,站点上一版线上数据)。

本表把这两代里「在当前数据中已不存在」的 id 映射到当前数据中的同一篇论文。

匹配顺序(每条旧记录取第一个唯一命中的键,命中多条且指向同一 id 也算唯一):
  a. (conference, year, pdf_url, paper_code)   —— 完全同一条
  b. (year, 归一化标题, pdf_url)               —— 同文件、编号被兜底重编
  c. (year, pdf_url)                            —— 同文件、标题笔误
  d. (year, 归一化标题)                          —— 同标题、文件号段变化
不参与匹配的旧记录: 当前数据里 id 仍存在的(无需迁移)。

幂等:输出只由「两个历史数据版本 + 当前 papers.json」决定,与 git HEAD 无关;
推导结果与磁盘字节一致时跳过写盘(连 mtime 都不变)。

用法:
  python scraper/emit_id_migration.py            # 生成/更新映射表
  python scraper/emit_id_migration.py --verify   # 只校验,不写盘
  python scraper/emit_id_migration.py --refs 89b4088,0630cef
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAPERS = ROOT / "site" / "data" / "papers.json"
OUT = ROOT / "site" / "data" / "id_migration.json"
PAPERS_PATH = "site/data/papers.json"

# 历史数据版本(按其 id 形态命名):旧代无年份 id、上一版线上含年份 id。
DEFAULT_REFS = ("89b4088", "0630cef")


def load_ref_papers(ref: str) -> list[dict]:
    """从指定 git 版本读 papers.json;读不到时报错退出,绝不静默产出空集合。"""
    proc = subprocess.run(
        ["git", "show", f"{ref}:{PAPERS_PATH}"],
        cwd=ROOT, capture_output=True,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr.decode("utf-8", "replace"))
        raise SystemExit(f"无法读取 {ref}:{PAPERS_PATH}")
    if not proc.stdout.strip():
        raise SystemExit(f"{ref}:{PAPERS_PATH} 内容为空")
    return json.loads(proc.stdout.decode("utf-8"))


def is_phuse(rec: dict) -> bool:
    return str(rec.get("conference", "")).lower().startswith("phuse")


def norm_title(title: str) -> str:
    return re.sub(r"\s+", " ", (title or "").strip()).lower()


def build_index(new_papers: list[dict]) -> dict[tuple, list[str]]:
    idx: dict[tuple, list[str]] = defaultdict(list)
    for rec in new_papers:
        if not is_phuse(rec) or not rec.get("pdf_url"):
            continue
        pdf = rec["pdf_url"]
        year = rec.get("year")
        title = norm_title(rec.get("title", ""))
        idx[("a", rec.get("conference", ""), year, pdf, rec.get("paper_code", ""))].append(rec["id"])
        idx[("b", year, title, pdf)].append(rec["id"])
        idx[("c", year, pdf)].append(rec["id"])
        idx[("d", year, title)].append(rec["id"])
    return idx


def resolve(rec: dict, idx: dict[tuple, list[str]]) -> str | None:
    pdf = rec.get("pdf_url", "")
    year = rec.get("year")
    title = norm_title(rec.get("title", ""))
    keys = [
        ("a", rec.get("conference", ""), year, pdf, rec.get("paper_code", "")),
        ("b", year, title, pdf),
        ("c", year, pdf),
        ("d", year, title),
    ]
    for key in keys:
        ids = idx.get(key)
        if not ids:
            continue
        if len(set(ids)) == 1:
            return ids[0]
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description="生成旧 PHUSE id -> 新 id 的收藏夹迁移表")
    ap.add_argument("--refs", default=",".join(DEFAULT_REFS),
                    help=f"逗号分隔的历史 git 版本,默认 {','.join(DEFAULT_REFS)}")
    ap.add_argument("--verify", action="store_true", help="只校验,不写盘")
    args = ap.parse_args()

    refs = [r.strip() for r in args.refs.split(",") if r.strip()]
    new_papers = json.loads(PAPERS.read_text(encoding="utf-8"))
    new_ids = {rec["id"] for rec in new_papers if is_phuse(rec)}
    idx = build_index(new_papers)

    mapping: dict[str, str] = {}
    unresolved: list[str] = []
    total_old = 0
    for ref in refs:
        old = [rec for rec in load_ref_papers(ref) if is_phuse(rec)]
        print(f"{ref}: 旧 PHUSE 记录 {len(old)}")
        for rec in old:
            total_old += 1
            old_id = rec["id"]
            if old_id in new_ids or old_id in mapping:
                continue
            target = resolve(rec, idx)
            if target:
                mapping[old_id] = target
            else:
                unresolved.append(f"{ref}:{old_id}")

    print(f"历史 PHUSE 记录合计: {total_old}")
    print(f"需要迁移: {len(mapping)}")
    print(f"无法匹配: {len(unresolved)}")
    for line in unresolved[:50]:
        print("  " + line)

    if unresolved:
        print("存在无法匹配的记录,拒绝写出映射表", file=sys.stderr)
        return 1

    data = json.dumps(
        {"version": 1, "map": mapping},
        ensure_ascii=False, separators=(",", ":"), sort_keys=True,
    ).encode("utf-8")

    if args.verify:
        ok = OUT.exists() and OUT.read_bytes() == data
        print("校验结果:", "PASS" if ok else "FAIL")
        return 0 if ok else 1

    if OUT.exists() and OUT.read_bytes() == data:
        print(f"字节无变化(已是目标状态),跳过写盘: {OUT}")
        return 0
    OUT.write_bytes(data)
    print(f"已写出 {OUT}: {len(data)} 字节")
    return 0


if __name__ == "__main__":
    sys.exit(main())