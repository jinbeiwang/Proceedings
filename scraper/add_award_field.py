"""一次性迁移:从现有缓存与 papers.json 派生获奖映射,写入 site/data/awards.json。

数据来源(零重抓、不联网):
  - PharmaSUG US: scraper/.cache/pharmasug-us_*.html 年度 proceedings 页中的
      <p><b>AP-108.</b> <a href="/proceedings/2026/AP/PharmaSUG-2026-AP-108.pdf">...
      <span style="color: red;"><b>*** BEST PAPER ***</b></span>...
    块内同时出现 PDF 直链与 BEST PAPER 标记,才判定该论文获奖。
  - PHUSE: papers.json 记录 keywords 中的奖项短语,规则复用
    spiders/phuse.py:award_from_keywords(与 spider 增量抓取同源)。

输出: site/data/awards.json,结构 {paper_id: award_label},键排序、紧凑、无末尾换行。
幂等: 推导结果与现有文件字节一致时跳过写盘(连 mtime 都不变)。
约束: 不修改 papers.json。

用法:
  python scraper/add_award_field.py            # 迁移(生成/更新 awards.json)
  python scraper/add_award_field.py --verify   # 只校验现有 awards.json 与源数据一致
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import stat
import sys
import tempfile
from collections import Counter, defaultdict
from pathlib import Path

log = logging.getLogger("add_award_field")

HERE = Path(__file__).resolve().parent
DEFAULT_CACHE = HERE / ".cache"
DEFAULT_PAPERS = HERE.parent / "site" / "data" / "papers.json"
DEFAULT_FILE = HERE.parent / "site" / "data" / "awards.json"

INDEX_URL = "https://pharmasug.org/past-conference-proceedings/"
PSG_AWARD = "Best Paper"

# 论文段落块:<p>...</p>(年度页里每篇论文一个块)
BLOCK_RE = re.compile(r"<p\b[^>]*>(.*?)</p>", re.S | re.I)
# PDF 直链:/proceedings/2026/AP/PharmaSUG-2026-AP-108.pdf
PDF_RE = re.compile(r"/proceedings/(\d{4})/([A-Z]+)/([\w.-]+)\.pdf", re.I)
# 块内论文编号:<b>AP-108.</b>
CODE_RE = re.compile(r"<b>\s*([A-Z]{2}-\d+)\s*\.", re.I)
BEST_RE = re.compile(r"BEST\s+PAPER", re.I)
# 索引页年份链接:pharmasug-2026-us/conference-proceedings/
YEAR_LINK_RE = re.compile(r"pharmasug-(\d{4})-us/conference-proceedings/?", re.I)


def load_papers(path: Path) -> list[dict]:
    return json.loads(path.read_text(encoding="utf-8"))


def derive_pharmasug(cache_dir: Path, papers: list[dict]) -> tuple[dict[str, str], list[int], list[int], list[tuple[str, str]]]:
    """从 PharmaSUG 缓存提取获奖映射。

    返回 (awards, 命中缓存年份, 缺失年份, 无法匹配的条目)。
    """
    by_code = {
        p["paper_code"].upper(): p["id"]
        for p in papers
        if p.get("conference") == "pharmasug-us" and p.get("paper_code")
    }

    files = sorted(cache_dir.glob("pharmasug-us_*.html"))
    if not files:
        raise FileNotFoundError(f"{cache_dir} 下没有 pharmasug-us_*.html 缓存")

    awards: dict[str, str] = {}
    found_years: set[int] = set()
    expected_years: set[int] = set()
    unmatched: list[tuple[str, str]] = []

    # 索引页缓存(文件名 md5 与 base._cache_path 一致)用于判定"缺失年份"。
    index_cache = cache_dir / f"pharmasug-us_{hashlib.md5(INDEX_URL.encode()).hexdigest()}.html"
    if index_cache.exists():
        expected_years = {
            int(m.group(1))
            for m in YEAR_LINK_RE.finditer(index_cache.read_text(encoding="utf-8", errors="replace"))
        }

    for path in files:
        html = path.read_text(encoding="utf-8", errors="replace")
        # 只要页面里出现 /proceedings/{year}/ 链接,即视为该年缓存存在
        # (命中 0 篇获奖也算已覆盖,不计入"缺失年份")
        found_years.update(int(y) for y in re.findall(r"/proceedings/(\d{4})/", html))
        if "/proceedings/" not in html:
            continue
        for block in BLOCK_RE.findall(html):
            if not BEST_RE.search(block):
                continue
            for m in PDF_RE.finditer(block):
                year = int(m.group(1))
                found_years.add(year)
                # 以链接文件名为主(它就是 papers.json 的 paper_code);
                # 块内 <b>AP-108.</b> 仅作兜底。
                paper_code = Path(m.group(3)).stem.upper()
                if paper_code not in by_code:
                    code_m = CODE_RE.search(block)
                    if code_m:
                        section, num = code_m.group(1).upper().split("-", 1)
                        paper_code = f"PharmaSUG-{year}-{section}-{num}"
                pid = by_code.get(paper_code.upper())
                if not pid:
                    unmatched.append((path.name, paper_code))
                    continue
                awards[pid] = PSG_AWARD

    # 缺失年份: 索引页列出、但没有任何年度页缓存的年份。
    missing_years = sorted(expected_years - found_years)
    return awards, sorted(found_years), missing_years, unmatched


def psg_years_without_cache(found_years: list[int], papers: list[dict]) -> list[int]:
    """papers.json 有 pharmasug-us 记录、但缓存中无年度页的年份(未覆盖,不臆造)。"""
    covered = set(found_years)
    paper_years = {
        p["year"]
        for p in papers
        if p.get("conference") == "pharmasug-us" and p.get("year")
    }
    return sorted(paper_years - covered)


def derive_phuse(papers: list[dict]) -> dict[str, str]:
    from spiders.phuse import award_from_keywords

    awards: dict[str, str] = {}
    for rec in papers:
        if not str(rec.get("conference", "")).startswith("phuse"):
            continue
        label = award_from_keywords(rec.get("keywords") or [])
        if label:
            awards[rec["id"]] = label
    return awards


def derive_all(cache_dir: Path, papers_path: Path):
    papers = load_papers(papers_path)
    psg, years, missing, unmatched = derive_pharmasug(cache_dir, papers)
    awards = derive_phuse(papers)
    awards.update(psg)
    return awards, papers, years, missing, unmatched


def serialize(awards: dict[str, str]) -> bytes:
    return json.dumps(
        awards, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    ).encode("utf-8")


def atomic_write(path: Path, data: bytes) -> None:
    """临时文件 + os.replace,读者任何时刻看到的都是完整文件。"""
    fd, tmp_name = tempfile.mkstemp(
        dir=str(path.parent), prefix=path.name + ".", suffix=".tmp"
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        if path.exists():
            os.chmod(tmp, stat.S_IMODE(path.stat().st_mode))
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def report(awards: dict[str, str], papers: list[dict], missing_years: list[int],
           years: list[int]) -> None:
    papers_by_id = {p["id"]: p for p in papers}
    by_conf: Counter = Counter()
    by_label: Counter = Counter()
    for pid, label in awards.items():
        by_conf[papers_by_id.get(pid, {}).get("conference", "(未匹配)")] += 1
        by_label[label] += 1

    log.info("-" * 50)
    log.info("获奖总数 %d", len(awards))
    log.info("按会议:")
    for conf, n in by_conf.most_common():
        log.info("  %-16s %d", conf, n)
    log.info("按奖项:")
    for label, n in by_label.most_common():
        log.info("  %-24s %d", label, n)
    log.info("索引页列出但无缓存的年份: %s", missing_years or "无")
    log.info("缓存已覆盖年份: %s", years)
    log.info("papers.json 有记录但无年度页缓存(未覆盖,不臆造): %s",
             psg_years_without_cache(years, papers) or "无")


def cmd_migrate(cache_dir: Path, papers_path: Path, path: Path) -> int:
    awards, papers, years, missing_years, unmatched = derive_all(cache_dir, papers_path)

    log.info("PharmaSUG 缓存覆盖年份: %s", years)
    if unmatched:
        log.error("%d 条 BEST PAPER 命中无法匹配 papers.json,未写盘:", len(unmatched))
        for name, code in unmatched[:20]:
            log.error("  %s paper_code=%s", name, code)
        return 1

    report(awards, papers, missing_years, years)
    new_raw = serialize(awards)

    if path.exists() and path.read_bytes() == new_raw:
        log.info("字节无变化(已是目标状态),跳过写盘: %s", path)
        return 0

    old_len = path.stat().st_size if path.exists() else 0
    atomic_write(path, new_raw)
    log.info("已写回 %s: %d -> %d 字节", path, old_len, len(new_raw))
    return 0


def cmd_verify(cache_dir: Path, papers_path: Path, path: Path) -> int:
    awards, papers, years, missing_years, unmatched = derive_all(cache_dir, papers_path)
    papers_by_id = {p["id"]: p for p in papers}
    current = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(current, dict):
        log.error("%s 顶层不是 JSON 对象", path)
        return 1

    invalid_id = [pid for pid in current if pid not in papers_by_id]
    label_mismatch = [
        pid for pid, label in current.items() if pid in papers_by_id and awards.get(pid) != label
    ]
    extra = [pid for pid in current if pid not in awards]
    missing = [pid for pid in awards if pid not in current]

    log.info("=" * 50)
    log.info("校验范围: 缓存年份 %s / 缺失年份 %s / unmatched 命中 %d",
             years, missing_years or "无", len(unmatched))
    log.info("现有 awards.json %d 条,源数据推导 %d 条", len(current), len(awards))
    log.info("  不存在的 paper_id          = %d", len(invalid_id))
    log.info("  标签与源数据不一致          = %d", len(label_mismatch))
    log.info("  文件多出源数据没有的 id     = %d", len(extra))
    log.info("  源数据有但文件缺失的 id     = %d", len(missing))
    for name, items in [("不存在", invalid_id), ("标签不符", label_mismatch),
                        ("多余 id", extra), ("缺失 id", missing)]:
        for pid in items[:10]:
            log.error("  %s: %s", name, pid)

    ok = not (invalid_id or label_mismatch or extra or missing or unmatched)
    report(awards, papers, missing_years, years)
    log.info("校验结果: %s", "PASS" if ok else "FAIL")
    return 0 if ok else 1


def main() -> int:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%H:%M:%S",
    )
    ap = argparse.ArgumentParser(description="从缓存与 papers.json 派生 awards.json")
    ap.add_argument("--cache", default=str(DEFAULT_CACHE), help="HTML 缓存目录")
    ap.add_argument("--papers", default=str(DEFAULT_PAPERS), help="papers.json 路径")
    ap.add_argument("--file", default=str(DEFAULT_FILE), help="awards.json 输出路径")
    ap.add_argument("--verify", action="store_true", help="只校验,不写盘")
    args = ap.parse_args()

    cache_dir = Path(args.cache)
    if not cache_dir.is_dir():
        log.error("缓存目录不存在: %s", cache_dir)
        return 1
    papers_path, out_path = Path(args.papers), Path(args.file)
    if not papers_path.exists():
        log.error("papers.json 不存在: %s", papers_path)
        return 1
    if args.verify:
        if not out_path.exists():
            log.error("awards.json 不存在: %s", out_path)
            return 1
        return cmd_verify(cache_dir, papers_path, out_path)
    return cmd_migrate(cache_dir, papers_path, out_path)


if __name__ == "__main__":
    sys.exit(main())
