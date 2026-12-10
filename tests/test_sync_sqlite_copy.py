"""اختبارات مزامنة نسخة SQLite في المستودع مع PostgreSQL.

السكربت scripts/sync_sqlite_copy.py بيقارن الملف بـPostgreSQL، وبيضيف الناقص بس،
وبيتحقق من اللي بناه، وبيوقف ويبلّغ لو فيه تعارض حقيقي. الاختبارات هنا بتغطي
المقارنة والبناء والتحقق وكل كود خروج، على اتصال PostgreSQL مزيّف وعلى نسخة من
الملف الحقيقي. مفيش أي اتصال بـNeon هنا.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import os
import shutil
import sqlite3
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import sync_sqlite_copy as ssc  # noqa: E402

REAL_DB = ROOT / "data" / "cbe_historical_data.db"
SCRAPE = "2026-12-02 22:00:00+00:00"


# --------------------------------------------------------------------- أدوات


class _FakeCursor:
    def __init__(self, conn):
        self._conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=None):
        self._conn.statements.append((" ".join(str(sql).split()), params))
        if self._conn.execute_error is not None:
            raise self._conn.execute_error

    def fetchall(self):
        return list(self._conn.rows)

    def fetchone(self):
        return self._conn.one


class _FakeConn:
    def __init__(self, rows=(), one=None, connect_error=None, execute_error=None):
        self.rows = list(rows)
        self.one = one
        self.connect_error = connect_error
        self.execute_error = execute_error
        self.statements = []
        self.closed = False
        self.autocommit = False

    def cursor(self):
        return _FakeCursor(self)

    def close(self):
        self.closed = True


def _pg(rows=(), one=None, **kwargs):
    """مصنع اتصال مزيّف: بيرجع (connect, conn)."""
    conn = _FakeConn(rows, one, **kwargs)

    def connect(uri, connect_timeout=15):
        if conn.connect_error is not None:
            raise conn.connect_error
        conn.uri = uri
        conn.timeout = connect_timeout
        return conn

    return connect, conn


def _row(tenor=91, yield_pct=22.5, session="03/12/2026", issue=None, scrape=SCRAPE):
    return ssc.BillRow(
        tenor=tenor,
        yield_pct=yield_pct,
        session_date=session,
        scrape_date=scrape,
        issue_date=issue,
    )


def _tuple(row):
    return (row.tenor, row.yield_pct, row.session_date, row.scrape_date, row.issue_date)


def _db(tmp_path, rows, name="copy.db"):
    path = tmp_path / name
    ssc.build_database(rows, path)
    return path


def _digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


# --------------------------------------------------------------- قراءة PostgreSQL


def test_read_postgres_returns_rows_and_closes_the_connection():
    connect, conn = _pg([(91, 22.5, "03/12/2026", SCRAPE, None)])
    rows = ssc.read_postgres("postgres://x", connect=connect)
    assert rows == [_row()]
    assert conn.closed is True
    assert conn.autocommit is True


def test_read_postgres_sets_a_statement_timeout():
    connect, conn = _pg([(91, 22.5, "03/12/2026", SCRAPE, None)])
    ssc.read_postgres("postgres://x", timeout_s=7, connect=connect)
    assert conn.statements[0][0].startswith("SET statement_timeout")
    assert conn.statements[0][1] == (7000,)
    assert conn.statements[1][0].startswith("SELECT")


def test_read_postgres_requires_a_uri():
    with pytest.raises(ssc.SourceError):
        ssc.read_postgres("")


def test_read_postgres_wraps_a_connection_failure():
    connect, _conn = _pg(connect_error=OSError("no route"))
    with pytest.raises(ssc.SourceError):
        ssc.read_postgres("postgres://x", connect=connect)


def test_read_postgres_wraps_a_query_failure():
    connect, _conn = _pg(execute_error=RuntimeError("boom"))
    with pytest.raises(ssc.SourceError):
        ssc.read_postgres("postgres://x", connect=connect)


def test_read_postgres_rejects_a_bad_row():
    connect, _conn = _pg([(91, "مش رقم", "03/12/2026", SCRAPE, None)])
    with pytest.raises(ssc.SourceError):
        ssc.read_postgres("postgres://x", connect=connect)


# --------------------------------------------------------------- قراءة الملف


def test_read_sqlite_treats_a_missing_file_as_empty(tmp_path):
    assert ssc.read_sqlite(tmp_path / "nope.db") == []


def test_read_sqlite_reads_the_real_repo_copy():
    """القراءة بتطابق الملف نفسه، مش رقم مثبّت: الملف بيكبر مع كل جلسة جديدة."""
    rows = ssc.read_sqlite(REAL_DB)
    con = sqlite3.connect(f"file:{REAL_DB}?mode=ro&immutable=1", uri=True)
    try:
        total = con.execute('SELECT COUNT(*) FROM "cbe_t_bills"').fetchone()[0]
        sessions = [
            row[0]
            for row in con.execute(
                'SELECT DISTINCT session_date FROM "cbe_t_bills" '
                "WHERE session_date IS NOT NULL"
            )
        ]
    finally:
        con.close()
    assert len(rows) == total > 0
    assert ssc.count_sessions(rows) == len(set(sessions))
    newest = max(dt.datetime.strptime(s, "%d/%m/%Y").date() for s in sessions)
    assert ssc.newest_session(rows) == newest.strftime("%d/%m/%Y")


def test_read_sqlite_handles_a_file_without_the_issue_column(tmp_path):
    path = tmp_path / "old.db"
    con = sqlite3.connect(str(path))
    con.execute(
        'CREATE TABLE "cbe_t_bills" ("tenor" INTEGER NOT NULL, "yield" REAL NOT NULL,'
        ' "session_date" TEXT NOT NULL, "scrape_date" DATETIME NOT NULL,'
        ' PRIMARY KEY ("tenor", "session_date"))'
    )
    con.execute(
        'INSERT INTO "cbe_t_bills" VALUES (91, 22.5, "03/12/2026", ?)', (SCRAPE,)
    )
    con.commit()
    con.close()
    assert ssc.read_sqlite(path) == [_row()]


def test_read_sqlite_rejects_a_file_without_the_table(tmp_path):
    path = tmp_path / "empty.db"
    sqlite3.connect(str(path)).close()
    with pytest.raises(ssc.SourceError):
        ssc.read_sqlite(path)


# --------------------------------------------------------------- المقارنة


def test_plan_is_in_sync_when_the_rows_match():
    rows = [_row(91), _row(182, 23.1)]
    plan = ssc.plan_sync(rows, rows)
    assert plan.diverged is False
    assert plan.needs_write is False
    assert plan.matching == 2


def test_plan_inserts_the_rows_the_file_lacks():
    pg = [_row(91), _row(182, 23.1)]
    plan = ssc.plan_sync(pg, [_row(91)])
    assert [r.key for r in plan.to_insert] == [(182, "03/12/2026")]
    assert plan.needs_write is True
    assert plan.diverged is False


def test_plan_flags_a_differing_yield():
    plan = ssc.plan_sync([_row(91, 22.5)], [_row(91, 22.9)])
    assert plan.diverged is True
    assert plan.yield_conflicts[0][0].yield_pct == 22.5
    assert plan.yield_conflicts[0][1].yield_pct == 22.9


def test_plan_flags_a_row_the_file_has_and_postgres_does_not():
    plan = ssc.plan_sync([_row(91)], [_row(91), _row(182, 23.1)])
    assert plan.diverged is True
    assert [r.key for r in plan.extra_in_file] == [(182, "03/12/2026")]


def test_plan_fills_an_empty_issue_date():
    plan = ssc.plan_sync([_row(91, issue="08/12/2026")], [_row(91, issue=None)])
    assert plan.issue_fills == [_row(91, issue="08/12/2026")]
    assert plan.needs_write is True
    assert plan.rows[0].issue_date == "08/12/2026"


def test_plan_flags_two_different_issue_dates():
    plan = ssc.plan_sync([_row(91, issue="08/12/2026")], [_row(91, issue="09/12/2026")])
    assert plan.diverged is True
    assert len(plan.issue_conflicts) == 1


def test_plan_keeps_the_file_issue_date_when_postgres_has_none():
    plan = ssc.plan_sync([_row(91, issue=None)], [_row(91, issue="08/12/2026")])
    assert plan.kept_issue == [_row(91, issue="08/12/2026")]
    assert plan.rows[0].issue_date == "08/12/2026"
    assert plan.needs_write is False
    assert plan.diverged is False


def test_plan_tolerates_a_yield_difference_inside_the_tolerance():
    plan = ssc.plan_sync([_row(91, 22.5)], [_row(91, 22.5004)])
    assert plan.diverged is False
    assert plan.needs_write is False


def test_plan_sorts_by_the_real_session_date_not_the_text():
    # ترتيب النص بيحط 31/08 قبل 29/11، والترتيب الصح بالتاريخ الحقيقي.
    rows = [_row(91, session="31/08/2026"), _row(91, session="29/11/2026")]
    plan = ssc.plan_sync(rows, [])
    assert [r.session_date for r in plan.rows] == ["31/08/2026", "29/11/2026"]
    assert ssc.newest_session(rows) == "29/11/2026"


# --------------------------------------------------------------- البناء


def test_build_writes_the_same_schema_the_app_expects(tmp_path):
    path = _db(tmp_path, [_row(91), _row(182, 23.1)])
    con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        columns = [row[1] for row in con.execute('PRAGMA table_info("cbe_t_bills")')]
        indexes = {
            row[0]
            for row in con.execute("SELECT name FROM sqlite_master WHERE type='index'")
        }
        count = con.execute('SELECT count(*) FROM "cbe_t_bills"').fetchone()[0]
        pk = con.execute('PRAGMA table_info("cbe_t_bills")').fetchall()
    finally:
        con.close()
    assert columns == ["tenor", "yield", "session_date", "scrape_date", "issue_date"]
    assert {"idx_session_date", "idx_date", "idx_tenor"} <= indexes
    assert count == 2
    assert [row[1] for row in pk if row[5]] == ["tenor", "session_date"]


def test_build_is_deterministic(tmp_path):
    rows = [_row(91, session="29/11/2026"), _row(182, 23.1, session="03/12/2026")]
    first = _db(tmp_path, rows, "a.db")
    second = _db(tmp_path, rows, "b.db")
    assert _digest(first) == _digest(second)


def test_build_leaves_no_wal_or_shm_sidecar(tmp_path):
    path = _db(tmp_path, [_row(91)])
    assert not Path(f"{path}-wal").exists()
    assert not Path(f"{path}-shm").exists()


def test_build_replaces_an_existing_file(tmp_path):
    path = _db(tmp_path, [_row(91)])
    ssc.build_database([_row(91), _row(182, 23.1)], path)
    assert len(ssc.read_sqlite(path)) == 2


# --------------------------------------------------------------- التحقق


def test_verify_accepts_a_correct_file(tmp_path):
    rows = [_row(91), _row(182, 23.1)]
    assert ssc.verify_database(_db(tmp_path, rows), rows) == []


def test_verify_catches_a_missing_row(tmp_path):
    path = _db(tmp_path, [_row(91)])
    problems = ssc.verify_database(path, [_row(91), _row(182, 23.1)])
    assert problems
    assert any("ناقصة" in problem for problem in problems)


def test_verify_catches_a_half_written_session(tmp_path):
    # جلسة ناقصة صف: أهم عطل ممكن يحصل في نص كتابة.
    path = _db(tmp_path, [_row(91), _row(182, 23.1)])
    con = sqlite3.connect(str(path))
    con.execute('DELETE FROM "cbe_t_bills" WHERE "tenor" = 182')
    con.commit()
    con.close()
    problems = ssc.verify_database(path, [_row(91), _row(182, 23.1)])
    assert any("جلسة 03/12/2026" in problem for problem in problems)


def test_verify_catches_a_different_yield(tmp_path):
    path = _db(tmp_path, [_row(91, 22.5)])
    problems = ssc.verify_database(path, [_row(91, 24.0)])
    assert any("عائد مختلف" in problem for problem in problems)


def test_verify_catches_a_different_issue_date(tmp_path):
    path = _db(tmp_path, [_row(91, issue=None)])
    problems = ssc.verify_database(path, [_row(91, issue="08/12/2026")])
    assert any("تاريخ إصدار" in problem for problem in problems)


def test_verify_catches_a_leftover_sidecar(tmp_path):
    path = _db(tmp_path, [_row(91)])
    Path(f"{path}-wal").write_bytes(b"x")
    problems = ssc.verify_database(path, [_row(91)])
    assert any("-wal" in problem for problem in problems)


def test_verify_catches_a_missing_file(tmp_path):
    assert ssc.verify_database(tmp_path / "nope.db", [_row(91)])


# --------------------------------------------------------------- التشغيل


def test_sync_writes_nothing_when_the_file_matches(tmp_path):
    rows = [_row(91), _row(182, 23.1)]
    path = _db(tmp_path, rows)
    before = _digest(path)
    stamp = os.stat(path).st_mtime_ns
    connect, _conn = _pg([_tuple(r) for r in rows])
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_OK
    assert result.changed is False
    assert _digest(path) == before
    assert os.stat(path).st_mtime_ns == stamp


def test_sync_adds_the_missing_session(tmp_path):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    pg = [_row(91, session="29/11/2026"), _row(91, session="03/12/2026")]
    connect, _conn = _pg([_tuple(r) for r in pg])
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_OK
    assert result.changed is True
    assert result.rows == 2
    assert result.sessions == 2
    assert result.newest == "03/12/2026"
    assert [r.key for r in ssc.read_sqlite(path)] == [
        (91, "29/11/2026"),
        (91, "03/12/2026"),
    ]


def test_sync_leaves_no_temp_file_behind(tmp_path):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    connect, _conn = _pg(
        [_tuple(_row(91, session="29/11/2026")), _tuple(_row(91, session="03/12/2026"))]
    )
    ssc.sync(path, "postgres://x", connect=connect)
    assert sorted(p.name for p in tmp_path.iterdir()) == ["copy.db"]


def test_sync_stops_on_divergence_and_leaves_the_file_alone(tmp_path):
    path = _db(tmp_path, [_row(91, 22.5)])
    before = _digest(path)
    connect, _conn = _pg([_tuple(_row(91, 24.0))])
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_DIVERGED
    assert result.changed is False
    assert _digest(path) == before
    assert "24.0" in result.reason and "22.5" in result.reason


def test_sync_refuses_an_empty_postgres(tmp_path):
    path = _db(tmp_path, [_row(91)])
    before = _digest(path)
    connect, _conn = _pg([])
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_SOURCE
    assert _digest(path) == before


def test_sync_reports_an_unreachable_postgres(tmp_path):
    path = _db(tmp_path, [_row(91)])
    connect, _conn = _pg(connect_error=OSError("down"))
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_SOURCE
    assert result.changed is False


def test_sync_reports_a_build_failure(tmp_path, monkeypatch):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    before = _digest(path)

    def broken_build(rows, target):
        raise sqlite3.OperationalError("disk full")

    monkeypatch.setattr(ssc, "build_database", broken_build)
    connect, _conn = _pg(
        [_tuple(_row(91, session="29/11/2026")), _tuple(_row(91, session="03/12/2026"))]
    )
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_BUILD
    assert _digest(path) == before


def test_sync_reports_a_verification_failure(tmp_path, monkeypatch):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    before = _digest(path)
    monkeypatch.setattr(ssc, "verify_database", lambda *a, **k: ["صف ناقص"])
    connect, _conn = _pg(
        [_tuple(_row(91, session="29/11/2026")), _tuple(_row(91, session="03/12/2026"))]
    )
    result = ssc.sync(path, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_BUILD
    assert _digest(path) == before
    assert sorted(p.name for p in tmp_path.iterdir()) == ["copy.db"]


def test_sync_dry_run_writes_nothing(tmp_path):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    before = _digest(path)
    connect, _conn = _pg(
        [_tuple(_row(91, session="29/11/2026")), _tuple(_row(91, session="03/12/2026"))]
    )
    result = ssc.sync(path, "postgres://x", connect=connect, dry_run=True)
    assert result.code == ssc.EXIT_OK
    assert result.changed is False
    assert _digest(path) == before


# --------------------------------------------------------------- الواجهة


def test_main_writes_the_workflow_outputs(tmp_path):
    path = _db(tmp_path, [_row(91, session="29/11/2026")])
    output = tmp_path / "out.txt"
    connect, _conn = _pg(
        [_tuple(_row(91, session="29/11/2026")), _tuple(_row(91, session="03/12/2026"))]
    )
    code = ssc.main(
        ["--db", str(path), "--uri", "postgres://x", "--output", str(output)],
        env={},
        connect=connect,
    )
    assert code == 0
    assert output.read_text(encoding="utf-8").splitlines() == [
        "changed=true",
        "rows=2",
        "sessions=2",
        "newest=03/12/2026",
    ]


def test_main_reads_the_output_path_from_the_environment(tmp_path):
    path = _db(tmp_path, [_row(91)])
    output = tmp_path / "out.txt"
    connect, _conn = _pg([_tuple(_row(91))])
    code = ssc.main(
        ["--db", str(path)],
        env={"POSTGRES_URI": "postgres://x", "GITHUB_OUTPUT": str(output)},
        connect=connect,
    )
    assert code == 0
    assert "changed=false" in output.read_text(encoding="utf-8")


def test_main_fails_without_a_uri(tmp_path, capsys):
    path = _db(tmp_path, [_row(91)])
    assert ssc.main(["--db", str(path)], env={}) == ssc.EXIT_SOURCE
    assert "::error::" in capsys.readouterr().out


# --------------------------------------------------------------- التنبيه


def _poster(accepted=True):
    sent = []

    def post(token, chat_id, text):
        sent.append((token, chat_id, text))
        return accepted

    return post, sent


def test_notify_sends_one_message_and_marks_the_day():
    post, sent = _poster()
    connect, conn = _pg(one=None)
    code = ssc.notify_failure(
        "تعارض في العائد",
        "postgres://x",
        env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c"},
        connect=connect,
        post=post,
    )
    assert code == 0
    assert len(sent) == 1
    assert "تعارض في العائد" in sent[0][2]
    assert any("INSERT INTO sent_alerts" in sql for sql, _ in conn.statements)


def test_notify_stays_quiet_when_the_day_is_already_marked():
    post, sent = _poster()
    today = ssc.cairo_today()
    connect, _conn = _pg(one=(today,))
    assert (
        ssc.notify_failure(
            "سبب",
            "postgres://x",
            env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c"},
            connect=connect,
            post=post,
        )
        == 0
    )
    assert sent == []


def test_notify_sends_again_the_next_day():
    post, sent = _poster()
    connect, _conn = _pg(one=("2026-12-09",))
    ssc.notify_failure(
        "سبب",
        "postgres://x",
        env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c"},
        connect=connect,
        post=post,
    )
    assert len(sent) == 1


def test_notify_respects_alerts_disabled():
    post, sent = _poster()
    connect, _conn = _pg(one=None)
    ssc.notify_failure(
        "سبب",
        "postgres://x",
        env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c", "ALERTS_ENABLED": ""},
        connect=connect,
        post=post,
    )
    assert sent == []


def test_notify_skips_without_credentials():
    post, sent = _poster()
    connect, _conn = _pg(one=None)
    ssc.notify_failure("سبب", "postgres://x", env={}, connect=connect, post=post)
    assert sent == []


def test_notify_fails_open_when_the_database_is_unreadable():
    """لو القاعدة نفسها واقعة، لازم يبعت: التنبيه الضايع أسوأ من تكرار."""
    post, sent = _poster()
    connect, _conn = _pg(connect_error=OSError("down"))
    ssc.notify_failure(
        "سبب",
        "postgres://x",
        env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c"},
        connect=connect,
        post=post,
    )
    assert len(sent) == 1


def test_notify_does_not_mark_the_day_when_telegram_refuses():
    post, sent = _poster(accepted=False)
    connect, conn = _pg(one=None)
    ssc.notify_failure(
        "سبب",
        "postgres://x",
        env={"TELEGRAM_BOT_TOKEN": "t", "TELEGRAM_CHAT_ID": "c"},
        connect=connect,
        post=post,
    )
    assert len(sent) == 1
    assert not any("INSERT INTO sent_alerts" in sql for sql, _ in conn.statements)


def test_telegram_post_reports_a_network_failure(monkeypatch):
    def boom(request, timeout=None):
        raise OSError("no network")

    monkeypatch.setattr(ssc.urllib.request, "urlopen", boom)
    assert ssc.telegram_post("t", "c", "نص") is False


def test_telegram_post_urlencodes_the_body(monkeypatch):
    seen = {}

    class _Response:
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def opener(request, timeout=None):
        seen["data"] = request.data
        return _Response()

    monkeypatch.setattr(ssc.urllib.request, "urlopen", opener)
    assert ssc.telegram_post("t", "c", "a b&c") is True
    assert seen["data"] == b"chat_id=c&text=a+b%26c"


def test_alerts_enabled_matches_the_app_rule():
    import constants as C

    cases = [
        ({}, True),
        ({"ALERTS_ENABLED": ""}, False),
        ({"ALERTS_ENABLED": "  "}, False),
        ({"ALERTS_ENABLED": "true"}, True),
        ({"ALERTS_ENABLED": "TRUE"}, True),
        ({"ALERTS_ENABLED": "false"}, False),
        ({"ALERTS_ENABLED": "1"}, False),
    ]
    for env, expected in cases:
        assert ssc.alerts_enabled(env) is expected
        assert C.alerts_enabled(env) is expected


# --------------------------------------------------------------- الملف الحقيقي


def test_the_real_repo_copy_is_in_sync_with_itself():
    rows = ssc.read_sqlite(REAL_DB)
    plan = ssc.plan_sync(rows, rows)
    assert plan.diverged is False
    assert plan.needs_write is False


def test_the_real_repo_copy_rebuilds_to_the_same_content(tmp_path):
    rows = ssc.read_sqlite(REAL_DB)
    path = _db(tmp_path, rows)
    assert ssc.verify_database(path, rows) == []
    rebuilt = ssc.read_sqlite(path)
    assert len(rebuilt) == len(rows)
    assert ssc.count_sessions(rebuilt) == ssc.count_sessions(rows)
    assert ssc.newest_session(rebuilt) == ssc.newest_session(rows)
    assert {r.key for r in rebuilt} == {r.key for r in rows}


def test_sync_updates_a_copy_of_the_real_file_with_one_new_session(tmp_path):
    copy = tmp_path / "real.db"
    shutil.copy2(REAL_DB, copy)
    rows = ssc.read_sqlite(copy)
    # جلسة مش موجودة في الملف خالص: بعد أحدث جلسة بثلاثة أيام. تاريخ مثبّت كان
    # بيبقى موجود في الملف بعد أول عطاء حقيقي، والاختبار كان بيرصد تعارضًا
    # حقيقيًا بدل ما يختبر الإضافة.
    newest = dt.datetime.strptime(ssc.newest_session(rows), "%d/%m/%Y").date()
    session = (newest + dt.timedelta(days=3)).strftime("%d/%m/%Y")
    pg = rows + [
        _row(91, 21.9, session=session),
        _row(182, 22.4, session=session),
    ]
    connect, _conn = _pg([_tuple(r) for r in pg])
    result = ssc.sync(copy, "postgres://x", connect=connect)
    assert result.code == ssc.EXIT_OK
    assert result.changed is True
    assert result.rows == len(rows) + 2
    assert result.sessions == ssc.count_sessions(rows) + 1
    assert result.newest == session
    assert ssc.verify_database(copy, pg) == []


# ------------------------------------- قاعدة جديدة مفيهاش عمود issue_date


class _UndefinedColumn(Exception):
    """نفس شكل خطأ psycopg2.errors.UndefinedColumn (pgcode 42703)."""

    pgcode = "42703"


class _FreshCursor:
    def __init__(self, conn):
        self._conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=None):
        text = " ".join(str(sql).split())
        upper = text.upper()
        if upper.startswith("ALTER"):
            if self._conn.alter_error is not None:
                raise self._conn.alter_error
            self._conn.statements.append(text)
            self._conn.issue_ready = True  # العمود بقى موجود
            return
        if upper.startswith("SELECT") and not self._conn.issue_ready:
            raise _UndefinedColumn('column "issue_date" does not exist')
        self._conn.statements.append(text)

    def fetchall(self):
        return list(self._conn.rows)

    def fetchone(self):
        return None


class _FreshConn:
    """اتصال مزيّف لقاعدة جديدة: أول SELECT بيرمي UndefinedColumn لحد ما العمود يتضاف."""

    def __init__(self, rows=(), alter_error=None):
        self.rows = list(rows)
        self.issue_ready = False
        self.alter_error = alter_error
        self.statements = []
        self.autocommit = False
        self.closed = False

    def cursor(self):
        return _FreshCursor(self)

    def close(self):
        self.closed = True


def test_read_postgres_adds_the_missing_issue_column_with_the_app_migration():
    conn = _FreshConn(rows=[(91, 25.0, "10/12/2026", SCRAPE, "17/12/2026")])
    calls = []

    def migrate(uri):
        calls.append(uri)
        conn.issue_ready = True  # المهاجرة بتضيف العمود

    rows = ssc.read_postgres(
        "postgres://x",
        connect=lambda uri, connect_timeout=15: conn,
        migrate=migrate,
    )
    assert [r.tenor for r in rows] == [91]
    assert rows[0].issue_date == "17/12/2026"
    assert calls == ["postgres://x"]
    assert conn.closed is True


def test_read_postgres_falls_back_to_alter_when_the_app_migration_is_unavailable():
    """شكل job المزامنة في جيت هب: السكربت لوحده وpsycopg2 بس، فمفيش sqlalchemy.

    المهاجرة بتفشل بـModuleNotFoundError، والمسار الاحتياطي بيضيف العمود بنفس
    جملة الـALTER على نفس الاتصال، والقراءة بتنجح في نفس التشغيلة.
    """
    conn = _FreshConn(rows=[(182, 24.4, "10/12/2026", SCRAPE, None)])

    def migrate(uri):
        raise ModuleNotFoundError("No module named 'sqlalchemy'")

    rows = ssc.read_postgres(
        "postgres://x",
        connect=lambda uri, connect_timeout=15: conn,
        migrate=migrate,
    )
    assert [r.tenor for r in rows] == [182]
    assert conn.issue_ready is True
    alters = [s for s in conn.statements if s.upper().startswith("ALTER")]
    assert alters == [ssc.ALTER_ISSUE_SQL]
    assert "IF NOT EXISTS" in alters[0]


def test_sync_fails_loudly_and_writes_nothing_when_the_column_cannot_be_added(
    tmp_path,
):
    copy = tmp_path / "copy.db"
    shutil.copy2(REAL_DB, copy)
    before = hashlib.sha256(copy.read_bytes()).hexdigest()
    conn = _FreshConn(alter_error=PermissionError("permission denied for table"))

    def migrate(uri):
        raise ModuleNotFoundError("No module named 'sqlalchemy'")

    result = ssc.sync(
        copy,
        "postgres://x",
        connect=lambda uri, connect_timeout=15: conn,
        migrate=migrate,
    )
    assert result.code == ssc.EXIT_SOURCE
    assert "issue_date" in result.reason
    assert "الملف لم يتغير" in result.reason
    assert hashlib.sha256(copy.read_bytes()).hexdigest() == before
