"""一次性迁移:为 site/data/papers.json 的每条记录补齐 `event` 字段。

背景(D1): PHUSE 论文按 S3 归档路径 `/Archive/{year}/{event}/...` 天然带事件类型
(Connect / SDE / Data Transparency / CSS),但记录里没有该字段,站点无法按事件筛选。
本脚本从已有 `pdf_url` 反解 event,**不重新抓取**。

用法:
  python add_event_field.py                        # 迁移(幂等,无改动时不写盘)
  python add_event_field.py --verify --before OLD  # 与迁移前文件逐条比对

幂等性: event 恒由 pdf_url 重新推导并置于记录末位;推导结果与现有字节一致时
直接跳过写盘,因此第二次运行是字节级零改动(连 mtime 都不变)。

写盘: 临时文件 + os.replace 原子替换,避免并发读者(本地预览)读到半截 JSON。
序列化参数与 main.py 保持一致(ensure_ascii=False, separators=(",", ":"), 无缩进,
文件末尾无换行),否则会产生整份文件的格式 diff。
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import stat
import sys
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import unquote

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("add_event_field")

HERE = Path(__file__).resolve().parent
DEFAULT_FILE = HERE.parent / "site" / "data" / "papers.json"

# PHUSE S3 归档路径: https://phuse.s3.eu-central-1.amazonaws.com/Archive/{year}/{event}/...
# event 段可能带 region/city(Connect / SDE / Data Transparency),也可能直接跟文件名(CSS),
# 因此只锚定到 event 段本身,不假设后续层级。
# 注意: 用 unquote 而非 unquote_plus —— URL 由 quote() 生成,空格编码为 %20,
# 字面 '+' 不代表空格。
ARCHIVE_RE = re.compile(
    r"^https://phuse\.s3\.eu-central-1\.amazonaws\.com/Archive/[^/]+/([^/]+)(?:/|$)"
)

PHUSE_PREFIX = "phuse"


def parse_event_from_pdf_url(pdf_url: str) -> str:
    """从 PHUSE S3 归档 URL 解析事件类型;无法解析时返回空字符串。"""
    m = ARCHIVE_RE.match(pdf_url or "")
    if not m:
        return ""
    return unquote(m.group(1))


def is_phuse(record: dict) -> bool:
    return str(record.get("conference", "")).startswith(PHUSE_PREFIX)


def apply_event(records: list[dict]) -> list[tuple[str, str, str]]:
    """就地补齐 event(恒置于末位)。返回无法解析的 PHUSE 记录 [(id, conference, pdf_url)]。

    先 pop 再赋值: event 已存在时也归一到末位,保证重复执行与 spider 输出一致。
    """
    unparsed: list[tuple[str, str, str]] = []
    for rec in records:
        if is_phuse(rec):
            event = parse_event_from_pdf_url(rec.get("pdf_url", ""))
            if not event:
                unparsed.append(
                    (rec.get("id", ""), rec.get("conference", ""), rec.get("pdf_url", ""))
                )
                continue
        else:
            event = ""
        rec.pop("event", None)
        rec["event"] = event
    return unparsed


def serialize(records: list[dict]) -> bytes:
    return json.dumps(records, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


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
        os.chmod(tmp, stat.S_IMODE(path.stat().st_mode))
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def report_distribution(records: list[dict]) -> None:
    by_conf: dict[str, Counter] = defaultdict(Counter)
    for rec in records:
        by_conf[rec.get("conference", "")][rec.get("event", "")] += 1

    log.info("-" * 50)
    log.info("会议 x event 分布:")
    for conf in sorted(by_conf):
        if not conf.startswith(PHUSE_PREFIX):
            continue
        total = sum(by_conf[conf].values())
        detail = " / ".join(f"{ev} {n}" for ev, n in sorted(by_conf[conf].items()))
        log.info("  %-12s (%d): %s", conf, total, detail)

    non_phuse = [r for r in records if not is_phuse(r)]
    blank = sum(1 for r in non_phuse if r.get("event", "") == "")
    log.info("非 PHUSE 记录 %d 条,event 为空字符串 %d 条", len(non_phuse), blank)
    log.info("PHUSE 记录 %d 条,event 空值 %d 条",
             len(records) - len(non_phuse),
             sum(1 for r in records if is_phuse(r) and not r.get("event")))


def cmd_migrate(path: Path) -> int:
    raw = path.read_bytes()
    records = json.loads(raw.decode("utf-8"))
    if not isinstance(records, list):
        log.error("%s 顶层不是 JSON 数组,放弃", path)
        return 1
    log.info("读取 %s: %d 条, %d 字节", path, len(records), len(raw))

    unparsed = apply_event(records)
    if unparsed:
        # 规格要求 PHUSE 记录不得留空 event: 宁可中止也不写半成品。
        log.error("%d 条 PHUSE 记录无法从 pdf_url 解析 event,未写盘:", len(unparsed))
        for pid, conf, url in unparsed[:20]:
            log.error("  id=%s conference=%s pdf_url=%s", pid, conf, url)
        if len(unparsed) > 20:
            log.error("  ... 另有 %d 条", len(unparsed) - 20)
        return 1

    new_raw = serialize(records)
    report_distribution(records)

    if new_raw == raw:
        log.info("字节无变化(已是目标状态),跳过写盘")
        return 0

    atomic_write(path, new_raw)
    log.info("已写回 %s: %d -> %d 字节 (+%d)", path, len(raw), len(new_raw),
             len(new_raw) - len(raw))
    return 0


def cmd_verify(path: Path, before_path: Path) -> int:
    """逐条比对迁移前后: 除新增 event 外不允许任何差异(含键顺序)。"""
    after = json.loads(path.read_text(encoding="utf-8"))
    before = json.loads(before_path.read_text(encoding="utf-8"))

    ok = True
    if len(after) != len(before):
        log.error("记录数不一致: before=%d after=%d", len(before), len(after))
        return 1

    non_event_diffs = 0
    order_diffs = 0
    event_mismatch = 0
    event_missing = 0
    event_not_last = 0
    event_type_bad = 0
    phuse_blank = 0
    non_phuse_nonblank = 0

    for b, a in zip(before, after):
        a_keys = [k for k in a.keys() if k != "event"]
        b_keys = list(b.keys())
        if a_keys != b_keys:
            order_diffs += 1
        stripped = {k: v for k, v in a.items() if k != "event"}
        if stripped != b:
            non_event_diffs += 1

        if "event" not in a:
            event_missing += 1
            continue
        ev = a["event"]
        if not isinstance(ev, str):
            event_type_bad += 1
        if list(a.keys())[-1] != "event":
            event_not_last += 1

        expected = parse_event_from_pdf_url(a.get("pdf_url", "")) if is_phuse(a) else ""
        if ev != expected:
            event_mismatch += 1
        if is_phuse(a) and not ev:
            phuse_blank += 1
        if not is_phuse(a) and ev != "":
            non_phuse_nonblank += 1

    log.info("=" * 50)
    log.info("diff 校验: before=%s (%d 条) after=%s (%d 条)",
             before_path, len(before), path, len(after))
    log.info("  非 event 字段差异数        = %d", non_event_diffs)
    log.info("  键顺序差异数(除 event)   = %d", order_diffs)
    log.info("  缺 event 键的记录数       = %d", event_missing)
    log.info("  event 非末位键的记录数    = %d", event_not_last)
    log.info("  event 类型非 str 的记录数 = %d", event_type_bad)
    log.info("  event 与 pdf_url 推导不符 = %d", event_mismatch)
    log.info("  PHUSE 记录 event 为空     = %d", phuse_blank)
    log.info("  非 PHUSE 记录 event 非空  = %d", non_phuse_nonblank)

    for label, n in [
        ("非 event 字段差异", non_event_diffs),
        ("键顺序差异", order_diffs),
        ("缺 event 键", event_missing),
        ("event 非末位", event_not_last),
        ("event 类型异常", event_type_bad),
        ("event 与推导不符", event_mismatch),
        ("PHUSE event 为空", phuse_blank),
        ("非 PHUSE event 非空", non_phuse_nonblank),
    ]:
        if n:
            log.error("校验失败: %s = %d", label, n)
            ok = False

    report_distribution(after)
    log.info("diff 校验结果: %s", "PASS" if ok else "FAIL")
    return 0 if ok else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="papers.json 补齐 event 字段(幂等迁移)")
    ap.add_argument("--file", default=str(DEFAULT_FILE), help="papers.json 路径")
    ap.add_argument("--verify", action="store_true",
                    help="只做校验,不写盘;需配合 --before")
    ap.add_argument("--before", default="", help="迁移前的 papers.json 路径(校验用)")
    args = ap.parse_args()

    path = Path(args.file)
    if args.verify:
        if not args.before:
            log.error("--verify 需要 --before 指定迁移前文件")
            return 2
        return cmd_verify(path, Path(args.before))
    return cmd_migrate(path)


if __name__ == "__main__":
    sys.exit(main())
