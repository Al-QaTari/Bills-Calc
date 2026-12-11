"""اختبارات ملف بيانات تطبيق الموبايل (data/app_feed.json).

الملف بيتكتب من PostgreSQL في وظيفة sqlite-sync، والتطبيق بيقراه من
raw.githubusercontent. الاختبارات هنا بتتحقق من أربع حاجات:
1) الشكل: مفاتيح ثابتة، مفيش أي حقل زيادة ممكن يتسرّب.
2) الثبات: نفس البيانات بتطلع نفس البايتات، فمفيش كوميت من غير تغيير حقيقي.
3) المطابقة: كل رقم في الملف بيطابق قاعدة البيانات وبيطابق نفس دوال التطبيق.
4) الحدود: مفيش أي جدول غير جدول العوائد، وأي فشل بيطلع بكود غير صفر.
"""

from __future__ import annotations

import datetime as dt
import json
import sqlite3
import sys
from pathlib import Path

import pandas as pd
import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import export_app_feed as feed  # noqa: E402

REAL_DB = ROOT / "data" / "cbe_historical_data.db"
COMMITTED = ROOT / "data" / "app_feed.json"
WORKFLOW = ROOT / ".github" / "workflows" / "scheduled_scrape.yml"


# ------------------------------------------------------------------ أدوات
def _sqlite_rows():
    con = sqlite3.connect(f"file:{REAL_DB}?mode=ro", uri=True)
    try:
        return con.execute(
            f'SELECT "tenor", "yield", "session_date", "scrape_date", "{feed.ISSUE_COLUMN}" '
            f'FROM "{feed.C.TABLE_NAME}"'
        ).fetchall()
    finally:
        con.close()


def repo_rows():
    return [
        feed.Row(
            tenor=int(tenor),
            yield_pct=float(yield_pct),
            session=feed.parse_session(session),
            scraped_at=feed.parse_scrape(scraped),
            issue_date=feed.parse_issue(issue),
        )
        for tenor, yield_pct, session, scraped, issue in _sqlite_rows()
    ]


def repo_frame():
    """نفس الجدول كـDataFrame، بالأجل موحّد زي ما التطبيق بيعرضه."""
    return pd.DataFrame(
        {
            "tenor": [feed.normalize_tenor(r.tenor) for r in repo_rows()],
            "yield": [r.yield_pct for r in repo_rows()],
            "session_date": [r.session.strftime("%d/%m/%Y") for r in repo_rows()],
        }
    )


def _keys(node):
    if isinstance(node, dict):
        for key, value in node.items():
            yield key
            yield from _keys(value)
    elif isinstance(node, list):
        for item in node:
            yield from _keys(item)


class _Cursor:
    def __init__(self, rows, error=None):
        self._rows = list(rows)
        self._error = error
        self.statements = []

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=None):
        self.statements.append(" ".join(str(sql).split()))
        if self._error is not None:
            raise self._error

    def fetchall(self):
        return list(self._rows)


class _Conn:
    def __init__(self, rows, error=None):
        self.autocommit = False
        self.cursor_obj = _Cursor(rows, error)

    def cursor(self):
        return self.cursor_obj

    def close(self):
        pass


def _connect(rows, error=None):
    def factory(*args, **kwargs):
        return _Conn(rows, error)

    return factory


# ------------------------------------------------------------------ الشكل
def test_the_document_has_exactly_the_agreed_keys():
    doc = feed.build_feed(repo_rows())

    assert list(doc) == [
        "schema",
        "generated_at",
        "basis_days",
        "data_as_of",
        "next_auction",
        "tenors",
        "sessions",
    ]
    assert doc["schema"] == feed.SCHEMA_VERSION == 1
    assert doc["basis_days"] == 365
    assert list(doc["next_auction"]) == ["date", "day"]
    assert doc["next_auction"]["day"] in ("sunday", "thursday")
    for entry in doc["tenors"]:
        assert list(entry) == ["days", "auction_day", "latest"]
        assert entry["auction_day"] in ("sunday", "thursday")
        assert list(entry["latest"]) == ["session", "yield", "change_pp", "issue_date"]
    for session in doc["sessions"]:
        assert list(session) == ["date", "yields"]


def test_generated_at_is_cairo_iso_time():
    doc = feed.build_feed(repo_rows())
    moment = dt.datetime.fromisoformat(doc["generated_at"])
    assert moment.utcoffset() == dt.timedelta(hours=2)
    assert moment.date().isoformat() >= doc["data_as_of"]


def test_the_committed_file_is_a_valid_document():
    """النسخة المحفوظة في المستودع بتتقرا وبتطابق الشكل."""
    doc = json.loads(COMMITTED.read_text(encoding="utf-8"))
    assert doc["schema"] == feed.SCHEMA_VERSION
    assert doc["sessions"] and doc["tenors"]
    assert set(doc) == {
        "schema",
        "generated_at",
        "basis_days",
        "data_as_of",
        "next_auction",
        "tenors",
        "sessions",
    }


# ------------------------------------------------------------------ الثبات
def test_the_same_rows_always_produce_the_same_bytes():
    first = feed.render(feed.build_feed(repo_rows()))
    second = feed.render(feed.build_feed(list(reversed(repo_rows()))))
    assert first == second


def test_nothing_is_written_when_nothing_changed(tmp_path):
    path = tmp_path / "app_feed.json"
    doc = feed.build_feed(repo_rows())
    assert feed.write_feed(doc, path) is True
    before = path.read_bytes()
    assert feed.write_feed(doc, path) is False
    assert path.read_bytes() == before


def test_a_new_session_changes_the_file(tmp_path):
    path = tmp_path / "app_feed.json"
    rows = repo_rows()
    assert feed.write_feed(feed.build_feed(rows), path) is True
    newest = max(r.session for r in rows)
    extra = feed.Row(
        tenor=91,
        yield_pct=26.5,
        session=newest + dt.timedelta(days=3),
        scraped_at=max(r.scraped_at for r in rows) + dt.timedelta(days=3),
    )
    assert feed.write_feed(feed.build_feed(rows + [extra]), path) is True
    doc = json.loads(path.read_text(encoding="utf-8"))
    assert doc["sessions"][0]["date"] == extra.session.isoformat()


# ------------------------------------------------------------- المطابقة
def test_every_tenor_matches_the_database():
    doc = feed.build_feed(repo_rows())
    rows = repo_rows()
    for entry in doc["tenors"]:
        same = [r for r in rows if feed.normalize_tenor(r.tenor) == entry["days"]]
        assert same, entry["days"]
        newest = max(same, key=lambda r: r.session)
        assert entry["latest"]["session"] == newest.session.isoformat()
        assert entry["latest"]["yield"] == round(newest.yield_pct, 3)
        assert entry["latest"]["issue_date"] == (
            newest.issue_date.isoformat() if newest.issue_date else None
        )


def test_sessions_are_newest_first_and_match_the_database():
    doc = feed.build_feed(repo_rows())
    dates = [s["date"] for s in doc["sessions"]]
    assert dates == sorted(dates, reverse=True)
    assert len(dates) == len(set(dates))
    assert dates[0] == doc["data_as_of"]
    assert len(dates) <= feed.SESSION_LIMIT
    # الجلسة الأحدث: نفس القيم اللي في القاعدة بعد توحيد الأجل
    newest = dt.date.fromisoformat(dates[0])
    expected = {
        str(feed.normalize_tenor(r.tenor)): round(r.yield_pct, 3)
        for r in repo_rows()
        if r.session == newest
    }
    assert doc["sessions"][0]["yields"] == expected


def _row(tenor, yield_pct, day, scraped_hour=22):
    return feed.Row(
        tenor=tenor,
        yield_pct=yield_pct,
        session=day,
        scraped_at=dt.datetime.combine(
            day, dt.time(scraped_hour), tzinfo=dt.timezone.utc
        ),
    )


def test_sessions_are_ordered_by_date_not_by_text():
    """التاريخ مخزّن نص DD/MM/YYYY، وترتيبه كنص غلط.

    «10/12/2026» بيسبق «06/12/2026» نصًا، و«31/08/2026» بيطلع أكبر من
    «29/11/2026». الترتيب لازم يكون بالتاريخ الحقيقي بعد التحويل.
    """
    rows = [
        _row(91, 25.0, dt.date(2026, 12, 6)),
        _row(91, 25.5, dt.date(2026, 12, 10)),
        _row(91, 26.0, dt.date(2026, 8, 31)),
        _row(91, 26.5, dt.date(2026, 11, 29)),
    ]
    doc = feed.build_feed(rows)
    assert [s["date"] for s in doc["sessions"]] == [
        "2026-12-10",
        "2026-12-06",
        "2026-11-29",
        "2026-08-31",
    ]
    assert doc["data_as_of"] == "2026-12-10"
    # ده بالظبط اللي الترتيب النصي كان هيديه: 31/08 كأنها الأحدث
    assert max(r.session.strftime("%d/%m/%Y") for r in rows) == "31/08/2026"


def test_the_cap_keeps_the_newest_400_sessions_by_date():
    start = dt.date(2024, 1, 1)
    rows = [
        _row(91, 20.0 + index * 0.01, start + dt.timedelta(days=index))
        for index in range(450)
    ]
    doc = feed.build_feed(rows)
    dates = [s["date"] for s in doc["sessions"]]
    assert len(dates) == feed.SESSION_LIMIT == 400
    assert dates[0] == (start + dt.timedelta(days=449)).isoformat()
    assert dates[-1] == (start + dt.timedelta(days=50)).isoformat()


def test_change_uses_the_previous_session_by_date():
    """الأجل 182: «19/11» أكبر من «10/12» نصًا، فالسابق لازم يتحدد بالتاريخ."""
    rows = [
        _row(182, 25.0, dt.date(2026, 11, 19)),
        _row(182, 25.6, dt.date(2026, 12, 3)),
        _row(182, 25.7, dt.date(2026, 12, 10)),
    ]
    doc = feed.build_feed(rows)
    latest = doc["tenors"][0]["latest"]
    assert latest["session"] == "2026-12-10"
    assert latest["change_pp"] == 0.1
    assert doc["next_auction"]["date"] == "2026-12-13"


def test_active_tenors_match_the_app():
    from tenors import latest_active_rows

    doc = feed.build_feed(repo_rows())
    expected = sorted(int(t) for t in latest_active_rows(repo_frame())["tenor"])
    assert [entry["days"] for entry in doc["tenors"]] == expected


def test_change_matches_the_app():
    """نفس رقم التغيّر اللي بطاقة الأجل بتعرضه (نقاط مئوية، 3 خانات)."""
    from ui import tenor_trend

    frame = repo_frame()
    # الترتيب بالتاريخ نفسه مش بنص يوم/شهر/سنة: الترتيب النصي بيقدّم 10/12 على
    # 06/12 في نفس الشهر.
    frame["_dt"] = pd.to_datetime(frame["session_date"], format="%d/%m/%Y")
    current = (
        frame.sort_values("_dt")
        .drop_duplicates("tenor", keep="last")
        .drop(columns="_dt")
    )
    app_changes = tenor_trend.change_vs_previous(current, frame)
    doc = feed.build_feed(repo_rows())
    for entry in doc["tenors"]:
        assert entry["latest"]["change_pp"] == app_changes.get(entry["days"])


def test_next_auction_matches_the_app():
    """نفس قاعدة التطبيق: العطاء القادم بعد لحظة السحب، مع الانتقال لو الجلسة موجودة."""
    from ui.home_page import get_next_auction_date

    for moment, data_as_of in (
        (dt.datetime(2026, 12, 10, 0, 0), dt.date(2026, 12, 10)),
        (dt.datetime(2026, 12, 10, 9, 0), dt.date(2026, 12, 10)),
        (dt.datetime(2026, 12, 11, 9, 0), dt.date(2026, 12, 10)),
        (dt.datetime(2026, 12, 6, 22, 0), dt.date(2026, 12, 6)),
        (dt.datetime(2026, 12, 8, 8, 0), dt.date(2026, 12, 6)),
    ):
        base = moment
        if base.weekday() in (3, 6) and data_as_of >= base.date():
            base = base + dt.timedelta(days=1)
        expected, _label = get_next_auction_date(base)
        assert feed.next_auction(moment, data_as_of) == expected.date()


def test_the_issue_column_is_the_same_name_the_app_uses():
    import gaps

    assert feed.ISSUE_COLUMN == gaps.ISSUE_DATE_COLUMN


# ------------------------------------------------------------- الخصوصية
def test_the_feed_reads_only_the_bills_table():
    sql = " ".join(feed.SELECT_SQL.split()).upper()
    assert sql.startswith("SELECT")
    assert f'FROM "{feed.C.TABLE_NAME.upper()}"' in sql
    assert "JOIN" not in sql
    assert "TBILL_PURCHASES" not in sql
    assert "LEDGER" not in sql


def test_the_exporter_never_touches_the_ledger():
    source = (ROOT / "scripts" / "export_app_feed.py").read_text(encoding="utf-8")
    assert "tbill_purchases" not in source
    assert "import ledger" not in source
    assert "LEDGER" not in source


def test_no_portfolio_field_can_leak_into_the_document():
    banned = {
        "id",
        "bill_id",
        "user",
        "user_id",
        "owner",
        "portfolio",
        "purchase",
        "face_value",
        "purchase_price",
        "sale_price",
        "amount",
        "tax",
        "profit",
        "maturity",
    }
    doc = feed.build_feed(repo_rows())
    assert not (set(_keys(doc)) & banned)


# ------------------------------------------------------------- الحدود
def test_an_empty_database_is_a_failure_not_an_empty_file():
    with pytest.raises(feed.FeedError):
        feed.build_feed([])


def test_a_bad_session_date_is_a_failure():
    with pytest.raises(feed.FeedError):
        feed.parse_session("2026-12-10")


def test_main_writes_nothing_when_the_database_is_empty(tmp_path):
    out = tmp_path / "app_feed.json"
    code = feed.main(
        ["--out", str(out), "--uri", "postgres://x"],
        env={},
        connect=_connect([]),
    )
    assert code == feed.EXIT_DATA
    assert not out.exists()


def test_main_fails_without_a_database_url(tmp_path, capsys):
    out = tmp_path / "app_feed.json"
    code = feed.main(["--out", str(out)], env={}, connect=_connect([]))
    assert code == feed.EXIT_SOURCE
    assert not out.exists()
    assert "POSTGRES_URI" in capsys.readouterr().err


def test_main_fails_when_the_database_is_unreadable(tmp_path):
    out = tmp_path / "app_feed.json"
    code = feed.main(
        ["--out", str(out), "--uri", "postgres://x"],
        env={},
        connect=_connect([], error=RuntimeError("down")),
    )
    assert code == feed.EXIT_SOURCE
    assert not out.exists()


def test_main_writes_the_file_and_reports_the_change(tmp_path, capsys):
    out = tmp_path / "app_feed.json"
    rows = _sqlite_rows()
    code = feed.main(
        ["--out", str(out), "--uri", "postgres://x"], env={}, connect=_connect(rows)
    )
    assert code == feed.EXIT_OK
    assert out.exists()
    assert "اتحدّث" in capsys.readouterr().out
    code = feed.main(
        ["--out", str(out), "--uri", "postgres://x"], env={}, connect=_connect(rows)
    )
    assert code == feed.EXIT_OK
    assert "متزامن" in capsys.readouterr().out


def test_verification_rejects_a_file_that_does_not_match(tmp_path):
    path = tmp_path / "app_feed.json"
    path.write_text('{"schema": 1}\n', encoding="utf-8")
    with pytest.raises(feed.FeedError):
        feed.verify_feed(path, feed.build_feed(repo_rows()))


# ------------------------------------------------------------- الـ workflow
def _sync_job():
    doc = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))
    return doc["jobs"]["sqlite-sync"]


def test_the_workflow_builds_the_feed_between_the_sync_and_the_commit():
    steps = _sync_job()["steps"]
    names = [s.get("name") for s in steps]
    ids = {s.get("id"): s for s in steps if s.get("id")}
    assert set(ids) >= {"sync", "export", "commit"}
    assert names.index(ids["export"]["name"]) > names.index(ids["sync"]["name"])
    assert names.index(ids["commit"]["name"]) > names.index(ids["export"]["name"])
    assert "continue-on-error" not in ids["export"]
    assert ids["export"]["env"]["POSTGRES_URI"] == "${{ secrets.POSTGRES_URI }}"
    assert "export_app_feed.py" in ids["export"]["run"]


def test_the_commit_covers_both_files_and_both_changed_flags():
    steps = _sync_job()["steps"]
    commit = next(s for s in steps if s.get("id") == "commit")
    pattern = commit["with"]["file_pattern"]
    assert "data/cbe_historical_data.db" in pattern
    assert "data/app_feed.json" in pattern
    condition = commit["if"]
    assert "steps.sync.outputs.changed" in condition
    assert "steps.export.outputs.changed" in condition
    assert "||" in condition


def test_the_workflow_checks_out_the_files_the_exporter_needs():
    steps = _sync_job()["steps"]
    sparse = steps[0]["with"]["sparse-checkout"]
    for needed in (
        "constants.py",
        "scripts/export_app_feed.py",
        "data/app_feed.json",
        "data/cbe_historical_data.db",
        "scripts/sync_sqlite_copy.py",
    ):
        assert needed in sparse


def test_the_failure_alert_can_name_the_export_failure():
    steps = _sync_job()["steps"]
    step = next(s for s in steps if "--notify-failure" in (s.get("run") or ""))
    assert step["env"]["EXPORT_OUTCOME"] == "${{ steps.export.outcome }}"
    assert "ملف بيانات التطبيق" in step["run"]
