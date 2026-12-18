#!/usr/bin/env python
"""تحديث ملفي المستودع (SQLite و app_feed) من PostgreSQL، خلف علم صريح، ومقفول افتراضيًا.

الخطة دي عمرها ما اتوافق عليها (البند D-9 في ملف المشاكل النهائي 2026-12-17)، فبتتبني
مقفولة: من غير `BILLS_ARTIFACT_REFRESH=1` السكربت مابيعملش حاجة أصلًا، ومابيفتحش
اتصال بقاعدة ولا بيلمس أي ملف. التشغيلة الخاملة بتخرج في صفر من غير أثر.

لما يتفتح، بيعمل حاجتين بس، بقراءة من PostgreSQL ومن غير أي كتابة فيه:
1. إعادة بناء `data/cbe_historical_data.db` من PostgreSQL (نفس `sync_sqlite_copy`،
   الكاتب الوحيد في السحابة).
2. إعادة بناء `data/app_feed.json` (نفس `export_app_feed`).
وبعدها بيتأكد إن الملفين متفقين مع أحدث جلسة في PostgreSQL، ولو فيه تأخر بيطلع بكود
غير صفر ورسالة بتقول الأرقام التلاتة.

مابيغيّرش حاجة في السحب: مابيكتبش في PostgreSQL، ومابيشغّلش السحب، ومابيغيّرش جدولته.
أكواد الخروج: 0 تمام أو معطّل، 1 المصدر مش مقروء، 2 تعارض في SQLite، 3 بناء فشل،
4 الملفان متأخران عن القاعدة.
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Optional, Sequence

PROJECT_DIR = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = Path(__file__).resolve().parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import export_app_feed as feed_export  # noqa: E402
import sync_sqlite_copy as sqlite_sync  # noqa: E402

import constants as C  # noqa: E402

ENABLE_ENV = "BILLS_ARTIFACT_REFRESH"
DEFAULT_DB_PATH = PROJECT_DIR / "data" / "cbe_historical_data.db"
DEFAULT_FEED_PATH = PROJECT_DIR / "data" / "app_feed.json"

EXIT_OK = 0
EXIT_SOURCE = 1
EXIT_DIVERGED = 2
EXIT_BUILD = 3
EXIT_STALE = 4

_TRUTHY = ("1", "true", "yes", "on")


@dataclass(frozen=True)
class Result:
    code: int
    ran: bool
    message: str
    sqlite_changed: bool = False
    feed_changed: bool = False


def enabled(env: Optional[Dict[str, str]] = None) -> bool:
    """العلم: غيابه = مقفول. أي قيمة في القائمة = مفتوح."""
    source = os.environ if env is None else env
    return str(source.get(ENABLE_ENV, "")).strip().lower() in _TRUTHY


def _as_date(value: Any) -> Optional[dt.date]:
    """تاريخ من «DD/MM/YYYY» أو ISO. غير كده None."""
    if value is None:
        return None
    text = str(value).strip()
    for fmt in ("%d/%m/%Y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def newest_session_in_sqlite(path: Path) -> Optional[dt.date]:
    """أحدث جلسة في ملف SQLite، أو None لو الملف مش موجود أو فاضي."""
    path = Path(path)
    if not path.exists():
        return None
    try:
        with sqlite3.connect(f"file:{path}?mode=ro", uri=True) as conn:
            row = conn.execute(
                f'select "{C.SESSION_DATE_COLUMN_NAME}" from "{C.TABLE_NAME}" '
                'order by substr("' + C.SESSION_DATE_COLUMN_NAME + '", 7, 4) || '
                'substr("' + C.SESSION_DATE_COLUMN_NAME + '", 4, 2) || '
                'substr("' + C.SESSION_DATE_COLUMN_NAME + '", 1, 2) desc limit 1'
            ).fetchone()
    except sqlite3.Error:
        return None
    return None if row is None else _as_date(row[0])


def staleness(source_newest: Any, sqlite_newest: Any, feed_as_of: Any) -> str:
    """رسالة التأخر لو الملفين مش على أحدث جلسة، أو نص فاضي لو متفقين."""
    source = _as_date(source_newest)
    stored = _as_date(sqlite_newest)
    feed = _as_date(feed_as_of)
    problems = []
    if source and stored != source:
        problems.append(f"SQLite على {stored} والقاعدة على {source}")
    if source and feed != source:
        problems.append(f"app_feed على {feed} والقاعدة على {source}")
    return "؛ ".join(problems)


def refresh(
    uri: str,
    db_path: Path = DEFAULT_DB_PATH,
    feed_path: Path = DEFAULT_FEED_PATH,
    connect: Optional[Callable[..., Any]] = None,
    env: Optional[Dict[str, str]] = None,
    dry_run: bool = False,
) -> Result:
    """تحديث الملفين لو العلم مفتوح. مابيرفعش استثناء: كل النتائج في Result."""
    if not enabled(env):
        return Result(
            EXIT_OK,
            False,
            f"معطّل: {ENABLE_ENV} مش مفتوح، ومفيش أي قراءة ولا كتابة.",
        )
    if not uri:
        return Result(EXIT_SOURCE, True, "POSTGRES_URI مش موجود")

    synced = sqlite_sync.sync(Path(db_path), uri, connect=connect, dry_run=dry_run)
    if synced.code != EXIT_OK:
        return Result(synced.code, True, f"SQLite: {synced.reason}")

    try:
        rows = feed_export.read_rows(uri, connect=connect)
        doc = feed_export.build_feed(rows)
        changed = False
        if not dry_run:
            changed = feed_export.write_feed(doc, Path(feed_path))
            feed_export.verify_feed(Path(feed_path), doc)
    except feed_export.FeedError as exc:
        return Result(EXIT_BUILD, True, f"app_feed: {exc}")

    lag = staleness(
        doc.get("data_as_of"),
        newest_session_in_sqlite(db_path),
        doc.get("data_as_of"),
    )
    if lag:
        return Result(
            EXIT_STALE,
            True,
            f"الملفان متأخران عن القاعدة: {lag}",
            sqlite_changed=synced.changed,
            feed_changed=changed,
        )
    return Result(
        EXIT_OK,
        True,
        f"متزامن: {synced.sessions} جلسة، أحدث جلسة {doc.get('data_as_of')}",
        sqlite_changed=synced.changed,
        feed_changed=changed,
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="تحديث ملفي المستودع من PostgreSQL (مقفول افتراضيًا)."
    )
    parser.add_argument(
        "--uri", default=None, help="رابط PostgreSQL (افتراضيًا POSTGRES_URI)"
    )
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH), help="مسار ملف SQLite")
    parser.add_argument(
        "--feed", default=str(DEFAULT_FEED_PATH), help="مسار ملف app_feed"
    )
    parser.add_argument("--dry-run", action="store_true", help="قارن من غير ما تكتب")
    return parser


def main(
    argv: Optional[Sequence[str]] = None,
    env: Optional[Dict[str, str]] = None,
    connect: Optional[Callable[..., Any]] = None,
) -> int:
    args = build_parser().parse_args(argv)
    source = os.environ if env is None else env
    uri = args.uri or (source.get("POSTGRES_URI") or "").strip()
    result = refresh(
        uri,
        db_path=Path(args.db),
        feed_path=Path(args.feed),
        connect=connect,
        env=source,
        dry_run=args.dry_run,
    )
    if result.code == EXIT_STALE:
        print(f"::error::{result.message}", file=sys.stderr)
    elif result.code != EXIT_OK:
        print(f"::error::{result.message}", file=sys.stderr)
    else:
        print(result.message)
    return result.code


if __name__ == "__main__":
    sys.exit(main())
