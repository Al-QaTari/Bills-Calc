"""تحديث ملفي المستودع خلف علم صريح: مقفول افتراضيًا، وما بيلمسش حاجة وهو مقفول.

البند D-9 في ملف المشاكل النهائي (2026-12-17): الخطة عمرها ما اتوافق عليها، فبتتبني
مقفولة. الاختبارات دي بتثبت الحدّين:

1. مقفول: مفيش اتصال بقاعدة، مفيش كتابة، مفيش لمس لأي ملف، وكود الخروج صفر.
2. مفتوح: الملفان بيتحدثوا من PostgreSQL (قراءة بس)، ولو المصدر مش مقروء أو الملفان
   متأخرين عن القاعدة، التشغيلة بتبقى حمرا برسالة بتقول الأرقام.
"""

from __future__ import annotations

import os
import sys
from datetime import date

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import refresh_artifacts as refresh  # noqa: E402

HEADER = "tenor,yield,session_date,scrape_date,issue_date"


class FakeCursor:
    def __init__(self, rows):
        self._rows = rows

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        self.sql = sql

    def fetchall(self):
        return self._rows


class FakeConn:
    def __init__(self, rows):
        self.rows = rows
        self.autocommit = False

    def cursor(self):
        return FakeCursor(self.rows)

    def close(self):
        pass


def _rows(sessions=("01/12/2026", "08/12/2026"), tenor=91, yield_pct=25.0):
    out = []
    for session in sessions:
        out.append((tenor, yield_pct, session, "2026-12-08T10:00:00+02:00", None))
    return out


def _connect(rows):
    calls = []

    def connect(uri, connect_timeout=15):
        calls.append(uri)
        return FakeConn(rows)

    connect.calls = calls
    return connect


def test_the_flag_is_off_by_default(monkeypatch):
    monkeypatch.delenv(refresh.ENABLE_ENV, raising=False)
    assert refresh.enabled() is False
    assert refresh.enabled({refresh.ENABLE_ENV: "0"}) is False
    assert refresh.enabled({refresh.ENABLE_ENV: "1"}) is True


def test_disabled_run_touches_nothing(tmp_path):
    db = tmp_path / "cbe.db"
    feed = tmp_path / "feed.json"
    connect = _connect(_rows())
    result = refresh.refresh(
        "postgresql://x/y", db_path=db, feed_path=feed, connect=connect, env={}
    )
    assert result.code == refresh.EXIT_OK
    assert result.ran is False
    assert connect.calls == []  # ولا اتصال واحد
    assert not db.exists() and not feed.exists()  # ولا ملف


def test_enabled_run_rebuilds_both_files(tmp_path):
    db = tmp_path / "cbe.db"
    feed = tmp_path / "feed.json"
    result = refresh.refresh(
        "postgresql://x/y",
        db_path=db,
        feed_path=feed,
        connect=_connect(_rows()),
        env={refresh.ENABLE_ENV: "1"},
    )
    assert result.code == refresh.EXIT_OK, result.message
    assert result.ran is True
    assert db.exists() and feed.exists()
    assert "2026-12-08" in feed.read_text(encoding="utf-8")


def test_an_unreadable_source_is_loud(tmp_path):
    def connect(uri, connect_timeout=15):
        raise RuntimeError("connection refused")

    db = tmp_path / "cbe.db"
    feed = tmp_path / "feed.json"
    result = refresh.refresh(
        "postgresql://x/y",
        db_path=db,
        feed_path=feed,
        connect=connect,
        env={refresh.ENABLE_ENV: "1"},
    )
    assert result.code == refresh.EXIT_SOURCE
    assert "SQLite" in result.message
    assert not db.exists() and not feed.exists()


def test_no_uri_is_loud():
    result = refresh.refresh("", env={refresh.ENABLE_ENV: "1"})
    assert result.code == refresh.EXIT_SOURCE
    assert "POSTGRES_URI" in result.message


def test_a_lagging_sqlite_file_is_reported_with_the_numbers(monkeypatch, tmp_path):
    db = tmp_path / "cbe.db"
    feed = tmp_path / "feed.json"
    # الملف اتبنى، بس أحدث جلسة فيه أقدم من القاعدة (زي كتابة نص كتبت)
    monkeypatch.setattr(
        refresh, "newest_session_in_sqlite", lambda _p: date(2026, 11, 24)
    )
    result = refresh.refresh(
        "postgresql://x/y",
        db_path=db,
        feed_path=feed,
        connect=_connect(_rows()),
        env={refresh.ENABLE_ENV: "1"},
    )
    assert result.code == refresh.EXIT_STALE
    assert "2026-11-24" in result.message
    assert "2026-12-08" in result.message


def test_staleness_helper_is_quiet_when_everything_agrees():
    assert refresh.staleness("2026-12-08", "08/12/2026", "2026-12-08") == ""
    assert "SQLite" in refresh.staleness("2026-12-08", "01/12/2026", "2026-12-08")
    assert "app_feed" in refresh.staleness("2026-12-08", "08/12/2026", "2026-12-01")
