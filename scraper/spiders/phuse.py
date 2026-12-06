"""PHUSE spider — 通过 Strapi CMS API 抓取 PHUSE 会议论文。

数据源(2026-08 实地核实):
  Strapi API: https://cms.phuse.global/api/archives
  - 公开无需认证,支持分页(pageSize 上限 100)
  - 总计 ~8100+ 篇论文,覆盖历年 PHUSE Connect / CSS / Working Group Events
  - 字段: event, year, city, region, title, author, company, co_author,
          educational_category, keywords, filename
  - PDF 托管在 S3: https://phuse.s3.eu-central-1.amazonaws.com/Archive/{year}/{event}/{region}/{city}/{filename}
  - filename 可能含多个文件(换行分隔): "PRE_AD06.pdf\nPAP_AD06.pdf"
  - 优先取 PAP_(论文),其次 PRE_(演示)

会议代码 -> 过滤条件:
  phuse-eu   -> region=EU
  phuse-us   -> region=US
  phuse-apac -> region=APAC
  phuse-css  -> event=CSS
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict
from pathlib import Path
from urllib.parse import quote, unquote

from base import BaseSpider, log
from models import Paper

# PHUSE stream 代码 -> 名称映射(从 Keywords 列提取)
STREAM_MAP = {
    "AD": "Application Development & Software Demonstrations",
    "ML": "Artificial Intelligence, Machine Learning and Large Language Models",
    "AS": "Analytics & Statistics & Analytical Risk-Based Monitoring",
    "OS": "Open Source Technologies",
    "DS": "Data Science",
    "RC": "Regulatory Compliance & Submission",
    "DM": "Data Management",
    "PV": "Pharmacovigilance",
    "ST": "Statistics",
    "TT": "Technology & Tools",
    "SD": "Software Development",
    "WK": "Workshop",
    "KN": "Keynote",
    "LN": "Late News",
    "RG": "Regulatory",
    "QT": "Quantitative Pharmacology",
    "EX": "Excellence",
    "IN": "Innovation",
    "LF": "Leadership & Future",
    "CM": "Communications",
    "ED": "Education",
    "DT": "Data Transparency",
    "AR": "Analytics and Risk Based Monitoring",
}

# 会议代码 -> 过滤条件
# exclude_event 用于消除跨会议重复: CSS 记录同时带 region=US/EU,
# 只按 region 过滤会把同一篇论文同时登记进 phuse-css 与 phuse-us/eu。
# Connect / SDE / Data Transparency 记录不带 CSS event,因此排除 CSS 不丢数据。
CONF_FILTERS = {
    "phuse-eu":   {"field": "region", "value": "EU",   "exclude_event": "CSS"},
    "phuse-us":   {"field": "region", "value": "US",   "exclude_event": "CSS"},
    "phuse-apac": {"field": "region", "value": "APAC", "exclude_event": "CSS"},
    "phuse-css":  {"field": "event",  "value": "CSS"},
}


def matches_conf_filter(attrs: dict, flt: dict) -> bool:
    """判断一条 archive 记录是否属于某会议(供 spider 与重建脚本共用)。"""
    field, value = flt["field"], flt["value"]
    if (attrs.get(field, "") or "").upper() != value.upper():
        return False
    excluded = flt.get("exclude_event")
    if excluded and (attrs.get("event", "") or "").upper() == excluded.upper():
        return False
    return True


S3_BASE = "https://phuse.s3.eu-central-1.amazonaws.com"
API_BASE = "https://cms.phuse.global/api/archives"
PAGE_SIZE = 100  # Strapi API 上限

# 奖项短语(标准写法,优先匹配长标签)。PHUSE 把奖项混在 keywords 里:
#   "AD06; Application Development & Software Demonstrations; Best in Stream"
# 也存在大小写变体("Best In Stream")和前缀变体
# ("Coding Tips & Tricks (CT) Best in Stream"),均归一为标准标签。
AWARD_LABELS = (
    "Best Connect Newcomer",
    "Best in Connect",
    "Best in Stream",
    "Best Newcomer",
)


def award_from_keywords(keywords: list[str]) -> str:
    """从 keywords 中提取奖项标签;无奖项返回空字符串。

    与 scraper/add_award_field.py 同源(该脚本直接复用本函数),
    保证 spider 增量抓取与历史数据迁移产出同一标签。
    """
    for kw in keywords:
        text = (kw or "").lower()
        for label in AWARD_LABELS:
            if label.lower() in text:
                return label
    return ""


def _slug(text: str) -> str:
    """只保留字母数字并转大写(用于 id 片段)。"""
    return re.sub(r"[^A-Za-z0-9]", "", text or "").upper()


def normalize_title(title: str) -> str:
    """消歧/去重用的标题归一化:去首尾空白、连续空白压成一个、转小写。"""
    return re.sub(r"\s+", " ", (title or "").strip()).lower()


def base_phuse_id(conference: str, year, event: str, paper_code: str, strapi_id) -> str:
    """PHUSE 论文基础 id: PHUSE-{区域}-{年份}-{事件}-{编号}。

    PHUSE 编号(AD01、PP01…)逐年复用,旧规则 {conference}-{paper_code} 会让
    旧年份整篇被新记录覆盖,因此把区域/年份/事件纳入键。兜底编号
    (PHUSE-{year}-XX-{strapi_id})改用 strapi id,保持稳定。
    """
    area = conference[len("phuse-"):].upper() if conference.startswith("phuse-") else conference.upper()
    code = paper_code or ""
    code_slug = f"X{strapi_id}" if code.upper().startswith("PHUSE-") else _slug(code)
    return f"PHUSE-{area}-{year}-{_slug(event)}-{code_slug}"


def _prefer(entries: list[tuple[Paper, object]]) -> tuple[Paper, object]:
    """同一篇论文的多条登记里挑一条: 有奖 > keywords 更长 > strapi id 更小(确定性)。"""
    ordered = sorted(entries, key=lambda x: (0 if x[0].award else 1, -len(x[0].keywords), x[1]))
    return ordered[0]


def dedupe_entries(entries: list[tuple[Paper, object]]) -> list[tuple[Paper, object]]:
    """按 (会议, 年份, 归一化标题, PDF URL) 合并同一文件的重复登记。

    CMS archive 会把同一个 PDF 以多个 strapi id 重复登记(实测 114 组 phuse-css)。
    这些记录标题/PDF 完全一致,只有 id/keywords 不同,url 兜底编号 X{strapi_id}
    因此产生不同 base id,后续按 base id 分组的去重抓不到。PDF 为空的记录不参与
    (不同来源可能共用标题但无 PDF,不能据此判同)。
    """
    buckets: dict[tuple, list[tuple[Paper, object]]] = defaultdict(list)
    passthrough: list[tuple[Paper, object]] = []
    for entry in entries:
        paper, sid = entry
        if paper.pdf_url:
            buckets[(paper.conference, paper.year, normalize_title(paper.title), paper.pdf_url)].append(entry)
        else:
            passthrough.append(entry)
    return passthrough + [_prefer(lst) for lst in buckets.values()]


def assign_phuse_ids(entries: list[tuple[Paper, object]]) -> list[Paper]:
    """按统一规则分配 id,并做同标题去重与残余冲突消歧。

    entries: [(Paper(已填 year/event/paper_code), strapi_id)]。
    先按 (会议, 年份, 标题, PDF) 合并重复登记,再按 id 分组:
    · 同 id 且归一化标题相同 -> 保留 1 条(排序见 _prefer)。
    · 同 id 但标题不同(源数据笔误) -> 每条 id 追加 "-" + md5(归一化标题) 前 6 位大写。
    """
    groups: dict[str, list[tuple[Paper, object]]] = defaultdict(list)
    for paper, sid in dedupe_entries(entries):
        key = base_phuse_id(paper.conference, paper.year, paper.event, paper.paper_code, sid)
        groups[key].append((paper, sid))

    kept: list[Paper] = []
    for base, items in groups.items():
        by_title: dict[str, list[tuple[Paper, object]]] = defaultdict(list)
        for it in items:
            by_title[normalize_title(it[0].title)].append(it)
        collides = len(by_title) > 1
        for title, lst in by_title.items():
            paper = _prefer(lst)[0]
            suffix = "-" + hashlib.md5(title.encode("utf-8")).hexdigest()[:6].upper() if collides else ""
            paper.id = base + suffix
            kept.append(paper)
    return kept

# S3 归档路径: {S3_BASE}/Archive/{year}/{event}/...
# event 段之后可能跟 region/city(Connect / SDE / Data Transparency),
# 也可能直接跟文件名(CSS),所以只锚定到 event 段本身。
# 空格在 URL 里编码为 %20,用 unquote(不是 unquote_plus)还原。
ARCHIVE_RE = re.compile(
    r"^https://phuse\.s3\.eu-central-1\.amazonaws\.com/Archive/[^/]+/([^/]+)(?:/|$)"
)


def parse_event_from_pdf_url(pdf_url: str) -> str:
    """从 S3 归档 URL 反解事件类型;无法解析时返回空字符串。

    与 scraper/add_event_field.py 的迁移规则保持一致: spider 写出的 event
    必须等于从其 pdf_url 能反解出的值,否则下次抓取会与迁移结果分叉。
    """
    m = ARCHIVE_RE.match(pdf_url or "")
    if not m:
        return ""
    return unquote(m.group(1))


class PHUSESpider(BaseSpider):
    conference = "phuse-eu"
    base_url = "https://phuse.global"
    rate_limit = 0.5  # API 很快,不需要太长间隔

    def collect(self) -> list[Paper]:
        # 获取全量数据(带共享缓存)
        all_items = self._fetch_all_archives()

        # 按会议代码过滤
        flt = CONF_FILTERS.get(self.conference)
        if not flt:
            log.warning("[%s] 未知 PHUSE 会议代码,返回全部数据", self.conference)
            filtered = all_items
        else:
            filtered = [
                item for item in all_items
                if matches_conf_filter(item.get("attributes", {}) or {}, flt)
            ]

        log.info("[%s] 过滤后 %d / %d 篇", self.conference, len(filtered), len(all_items))

        # 转换为 Paper 对象;id 需含区域/年份/事件,否则跨年编号复用会被去重/覆盖。
        entries: list[tuple[Paper, object]] = []
        for item in filtered:
            paper = self._make_paper_from_item(item)
            if paper:
                entries.append((paper, item.get("id")))

        papers = assign_phuse_ids(entries)

        log.info("[%s] 共 %d 篇", self.conference, len(papers))
        return papers

    # ---- Strapi API 调用 ----
    def _fetch_all_archives(self) -> list[dict]:
        """获取全量 PHUSE Archive 数据(所有地区/事件)。
        使用共享缓存文件,避免多个 PHUSE 会议代码重复请求。
        """
        cache_file = self._shared_cache_path()
        if cache_file and cache_file.exists():
            log.info("[%s] 使用共享缓存: %s", self.conference, cache_file)
            try:
                return json.loads(cache_file.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, OSError):
                pass

        all_items: list[dict] = []
        page = 1
        total_pages = 1

        while page <= total_pages:
            url = f"{API_BASE}?pagination[page]={page}&pagination[pageSize]={PAGE_SIZE}&sort=year:desc"
            self._throttle()
            try:
                resp = self._client.get(url, timeout=30.0)
                if resp.status_code != 200:
                    log.warning("[%s] API 第 %d 页 HTTP %s", self.conference, page, resp.status_code)
                    break
                data = resp.json()
                items = data.get("data", [])
                all_items.extend(items)
                pagination = data.get("meta", {}).get("pagination", {})
                total_pages = pagination.get("pageCount", 1)
                total = pagination.get("total", 0)
                log.info("[%s] API 第 %d/%d 页, 获取 %d 条 (累计 %d/%d)",
                         self.conference, page, total_pages, len(items), len(all_items), total)
                page += 1
            except Exception as exc:
                log.warning("[%s] API 第 %d 页异常: %s", self.conference, page, exc)
                break

        # 保存共享缓存
        if cache_file and all_items:
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cache_file.write_text(json.dumps(all_items, ensure_ascii=False), encoding="utf-8")
            log.info("[%s] 共享缓存已保存: %d 条 -> %s",
                     self.conference, len(all_items), cache_file)

        return all_items

    def _shared_cache_path(self) -> Path | None:
        """共享缓存路径(所有 PHUSE 会议代码共用)。"""
        if not self.cache_dir:
            return None
        return self.cache_dir / "phuse_shared_api.json"

    # ---- 数据转换 ----
    def _make_paper_from_item(self, item: dict) -> Paper | None:
        """将 Strapi API 条目转换为 Paper 对象。"""
        attrs = item.get("attributes", {})
        if not attrs:
            return None

        title = (attrs.get("title") or "").strip()
        if not title:
            return None

        year_str = str(attrs.get("year") or "").strip()
        try:
            year = int(year_str)
        except ValueError:
            return None

        # 解析 keywords: "AD06; Application Development & Software Demonstrations; Best in Stream"
        keywords_raw = (attrs.get("keywords") or "").strip()
        section_code, section_name = _parse_keywords(keywords_raw)

        # 从标题提取论文编号: "AD06: Harnessing..." -> AD06
        paper_code = _extract_paper_code(title, keywords_raw)

        # 构造 PDF URL
        filename_raw = (attrs.get("filename") or "").strip()
        pdf_url = self._construct_pdf_url(filename_raw, attrs)
        if not pdf_url:
            return None

        # event 从最终 URL 反解(而非直接取 attrs["event"]),保证与迁移脚本同源
        event = parse_event_from_pdf_url(pdf_url)
        if not event:
            log.warning("[%s] 无法从 URL 解析 event: %s", self.conference, pdf_url)

        # 作者
        author = (attrs.get("author") or "").strip()
        co_author = (attrs.get("co_author") or "").strip()
        authors = [a for a in [author, co_author] if a]

        # 论文编号兜底
        if not paper_code:
            paper_code = f"PHUSE-{year}-{section_code or 'XX'}-{item.get('id', '???')}"

        keywords = [k.strip() for k in keywords_raw.split(";") if k.strip()]

        return self.make_paper(
            title=title,
            authors=authors,
            year=year,
            section_code=section_code,
            section_name=section_name,
            paper_code=paper_code,
            pdf_url=pdf_url,
            source_url=f"https://phuse.global/Communications/PHUSE_Archive",
            keywords=keywords,
            event=event,
            award=award_from_keywords(keywords),
        )

    def _construct_pdf_url(self, filename_raw: str, attrs: dict) -> str:
        """从 filename 字段和元数据构造 PDF URL。
        filename 格式: "PRE_AD06.pdf\nPAP_AD06.pdf" (可能多行)
        S3 路径: Archive/{year}/{event}/{region}/{city}/{filename}
        """
        if not filename_raw:
            return ""

        # 解析文件名列表,优先 PAP_ (论文) 其次 PRE_ (演示)
        files = [f.strip() for f in filename_raw.split("\n") if f.strip()]
        if not files:
            return ""

        chosen = ""
        for f in files:
            if f.upper().startswith("PAP_") and f.lower().endswith(".pdf"):
                chosen = f
                break
        if not chosen:
            for f in files:
                if f.lower().endswith(".pdf"):
                    chosen = f
                    break
        if not chosen:
            return ""

        year = attrs.get("year", "")
        event = attrs.get("event", "Connect")
        region = attrs.get("region", "")
        city = attrs.get("city", "")

        # 构造 S3 URL
        # Connect 事件: Archive/{year}/Connect/{region}/{city}/{filename}
        # CSS 事件: Archive/{year}/CSS/{filename} (可能无 region/city)
        if event.upper() == "CSS":
            path = f"Archive/{year}/CSS/{chosen}"
        else:
            path = f"Archive/{year}/{event}/{region}/{city}/{chosen}"

        return f"{S3_BASE}/{quote(path)}"


def _parse_keywords(keywords: str) -> tuple[str, str]:
    """从 Keywords 字段解析 stream 代码和名称。
    格式: "AD06; Application Development & Software Demonstrations; Best in Stream"
    """
    if not keywords:
        return "", ""
    parts = [p.strip() for p in keywords.split(";") if p.strip()]
    if not parts:
        return "", ""

    # 第一部分通常是论文编号(含 stream 代码): AD06
    code_part = parts[0]
    code_match = re.match(r"^([A-Z]+)(\d+)", code_part)
    stream_code = code_match.group(1) if code_match else ""

    # 第二部分(如果存在)是 stream 全名
    stream_name = ""
    if len(parts) > 1:
        stream_name = parts[1]
    elif stream_code:
        stream_name = STREAM_MAP.get(stream_code, stream_code)

    return stream_code, stream_name


def _extract_paper_code(title: str, keywords: str) -> str:
    """从标题或关键词中提取论文编号。"""
    # 从标题前缀提取: "AD06: Harnessing..." -> AD06
    m = re.match(r"^([A-Z]+\d+)\s*[:：]?\s*", title)
    if m:
        return m.group(1)
    # 从 keywords 提取
    if keywords:
        m = re.match(r"^([A-Z]+\d+)", keywords.strip())
        if m:
            return m.group(1)
    return ""
