"""一次性重建脚本:修复 PHUSE 论文 id 跨年覆盖,重生成 papers.json。

背景:
  PHUSE 论文编号(AD01、PP01…)逐年复用。旧 id 规则 {conference}-{paper_code}
  不含年份,导致每个编号只保留最新一年那篇,旧年份整篇丢失(8,497 行 -> 4,003 条)。

新 id: PHUSE-{区域}-{年份}-{事件slug}-{编号slug}(实现见 spiders/phuse.py:
base_phuse_id / assign_phuse_ids,与 spider 增量抓取同源)。

本脚本:
  1. 读 scraper/.cache/phuse_shared_api.json 与 site/data/papers.json(零联网);
  2. 用 PHUSESpider._make_paper_from_item 解析,套用与 spider 相同的 id 规则;
  3. added_at:按 (conference, year, pdf_url) 命中旧记录则沿用(实测 3,767 条),
     新增记录取 archive 行 attributes.createdAt(规范成 +00:00、秒精度);
  4. 删除全部 conference 以 phuse 开头的旧记录,非 PHUSE 记录原样保留;
  5. 按 (conference, year, paper_code) 排序,与 main.py 一致;
  6. 紧凑单行 JSON(ensure_ascii=False、separators=(",",":")、无末尾换行)。

幂等:推导结果与现有文件字节一致时跳过写盘(连 mtime 都不变)。

用法:
  python scraper/rebuild_phuse_ids.py            # 重建
  python scraper/rebuild_phuse_ids.py --verify   # 只校验,不写盘
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from models import CONFERENCES  # noqa: E402
from spiders.phuse import (  # noqa: E402
    CONF_FILTERS, PHUSESpider, assign_phuse_ids, matches_conf_filter,
)

DEFAULT_CACHE = HERE / ".cache" / "phuse_shared_api.json"
DEFAULT_PAPERS = HERE.parent / "site" / "data" / "papers.json"

# papers.json 记录的键序不变量(event 必须在最后)
KEY_ORDER = (
    "id", "title", "authors", "year", "conference", "conference_name",
    "section_code", "section_name", "paper_code", "pdf_url", "source_url",
    "abstract", "keywords", "lang", "region", "added_at", "event",
)


def normalize_created_at(raw: str) -> str:
    """'2026-11-30T16:05:38.173Z' -> '2026-11-30T16:05:38+00:00'(UTC、秒精度)。"""
    dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat()


def derive_cache_rows(cache: list[dict]) -> list[tuple[str, dict]]:
    """按四个 PHUSE 会议代码过滤缓存,返回 [(conference, item)]。

    过滤规则与 spider 同源(phuse.py:matches_conf_filter):CSS 记录不再
    重复归入 phuse-eu/us/apac。
    """
    rows: list[tuple[str, dict]] = []
    for conf, flt in CONF_FILTERS.items():
        for item in cache:
            attrs = item.get("attributes", {}) or {}
            if matches_conf_filter(attrs, flt):
                rows.append((conf, item))
    return rows


def build_papers(cache: list[dict], old_papers: list[dict]) -> list[dict]:
    """推导新的全量 papers 列表(PHUSE 重建 + 非 PHUSE 原样)。"""
    # 旧记录 added_at 索引:同 (conference, year, pdf_url) 的旧记录共享同一 added_at
    old_added: dict[tuple, str] = {}
    for p in old_papers:
        if str(p.get("conference", "")).startswith("phuse"):
            key = (p["conference"], p.get("year"), p.get("pdf_url", ""))
            old_added.setdefault(key, p.get("added_at", ""))

    spider = PHUSESpider(cache_dir=None)
    entries = []
    for conf, item in derive_cache_rows(cache):
        if spider.conference != conf:
            spider.conference = conf
            spider.meta = CONFERENCES.get(conf, {})
        paper = spider._make_paper_from_item(item)
        if paper is None:
            continue
        paper._created_at = normalize_created_at(
            (item.get("attributes") or {}).get("createdAt", "")
        )
        entries.append((paper, item.get("id")))

    rebuilt: list[dict] = []
    for paper in assign_phuse_ids(entries):
        rec = paper.to_dict()
        key = (rec["conference"], rec["year"], rec["pdf_url"])
        rec["added_at"] = old_added.get(key) or paper._created_at
        rebuilt.append({k: rec[k] for k in KEY_ORDER})

    others = [p for p in old_papers if not str(p.get("conference", "")).startswith("phuse")]
    merged = others + rebuilt
    merged.sort(key=lambda p: (p.get("conference", ""), p.get("year") or 0,
                               p.get("paper_code", "")))
    return merged


def serialize(papers: list[dict]) -> bytes:
    return json.dumps(
        papers, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")


def report(papers: list[dict]) -> None:
    from collections import Counter
    by_conf = Counter(p.get("conference", "") for p in papers)
    phuse_total = sum(n for c, n in by_conf.items() if c.startswith("phuse"))
    print(f"总数 {len(papers)} 条;PHUSE {phuse_total} 条")
    for c, n in sorted(by_conf.items(), key=lambda x: -x[1]):
        print(f"  {c:<20} {n}")


def main() -> int:
    ap = argparse.ArgumentParser(description="重建 PHUSE id 并写回 papers.json")
    ap.add_argument("--cache", default=str(DEFAULT_CACHE))
    ap.add_argument("--papers", default=str(DEFAULT_PAPERS))
    ap.add_argument("--verify", action="store_true", help="只校验,不写盘")
    args = ap.parse_args()

    cache_path, papers_path = Path(args.cache), Path(args.papers)
    if not cache_path.exists():
        print(f"缓存不存在: {cache_path}", file=sys.stderr)
        return 1
    if not papers_path.exists():
        print(f"papers.json 不存在: {papers_path}", file=sys.stderr)
        return 1

    cache = json.loads(cache_path.read_text(encoding="utf-8"))
    old_papers = json.loads(papers_path.read_text(encoding="utf-8"))
    merged = build_papers(cache, old_papers)
    report(merged)
    new_bytes = serialize(merged)
    old_bytes = papers_path.read_bytes()

    if args.verify:
        ok = old_bytes == new_bytes
        print("校验结果:", "PASS" if ok else "FAIL")
        return 0 if ok else 1

    if old_bytes == new_bytes:
        print("字节无变化(已是目标状态),跳过写盘:", papers_path)
        return 0

    papers_path.write_bytes(new_bytes)
    print(f"已写回 {papers_path}: {len(old_bytes)} -> {len(new_bytes)} 字节")
    return 0


if __name__ == "__main__":
    sys.exit(main())
