"""حماية مساحة Neon: سقف الملاحظة، تنبيه الحجم في سكريبت النسخ الاحتياطي، وإجراءات الصيانة (C و D)."""

import csv
import os
import re
import shutil
import subprocess
import sys
from datetime import datetime

import pytest
from sqlalchemy import create_engine, text

import constants as C
import db_access
from tests import support
from tests.pg_local import local_pg_uri

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import db_maintenance as dm  # noqa: E402


def _src(*parts):
    return open(os.path.join(ROOT, *parts), encoding="utf-8").read()


# اختبارات الملء بتعمل وتمسح جداول: بتشتغل على قاعدة محلية بس، مش على Neon الحقيقية أبدًا.
# الفحص على الرابط نفسه مش على وجود المتغير، لأن load_dotenv() بيقدر يملأ
# POSTGRES_URI من .env بعد ما الشل يكون فاضي (شوف tests/pg_local.py).
LOCAL_PG = bool(local_pg_uri())


def test_note_cap_is_on_new_input_only():
    assert C.LEDGER_NOTE_MAX_CHARS == 500
    src = _src("ui", "portfolio.py")
    assert "max_chars=C.LEDGER_NOTE_MAX_CHARS" in src
    # المهم المعنى (قصّ الملاحظة الجديدة بس)، مش المسافات اللي black بيغيّرها
    assert re.search(r'\(note or ""\)\[:\s*C\.LEDGER_NOTE_MAX_CHARS\]\s*or None', src)
    # طبقة الدفتر مابتقصّش أي حاجة: الملاحظات القديمة الطويلة بتفضل زي ما هي
    assert "LEDGER_NOTE_MAX_CHARS" not in _src("ledger.py")


def test_backup_script_has_storage_alert_that_never_blocks_backup():
    sh = _src("scripts", "db_backup.sh")
    subprocess.run(
        ["bash", "-n", os.path.join(ROOT, "scripts", "db_backup.sh")], check=True
    )
    assert "pg_database_size" in sh and "|| true" in sh  # فشل الاستعلام ما بيوقفش النسخ
    assert "LIMIT_MB*70" in sh and "LIMIT_MB*85" in sh
    wf = _src(".github", "workflows", "db_backup.yml")
    assert "id: backup" in wf and "steps.backup.outputs.size_level" in wf
    assert set(re.findall(r"secrets\.([A-Z_]+)", wf)) == {
        "POSTGRES_URI",
        "BACKUP_PASSPHRASE",
        "BACKUP_REPO_TOKEN",
        "BACKUP_REPO",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
    }


@pytest.fixture
def eng():
    e = create_engine("sqlite://")
    with e.begin() as k:
        k.execute(
            text(
                "CREATE TABLE sent_alerts (alert_hash VARCHAR(64) PRIMARY KEY, sent_at VARCHAR(40))"
            )
        )
        k.execute(
            text("CREATE TABLE tbill_purchases (id INTEGER PRIMARY KEY, note TEXT)")
        )
        k.execute(text("INSERT INTO tbill_purchases VALUES (1, 'keep me')"))
        rows = [
            ("a1", "2024-01-05T10:00:00"),  # أقدم من سنة
            ("a2", "2025-06-01T10:00:00"),
            ("a3", "2026-11-30T10:00:00"),
            ("bad", "garbage"),  # تاريخ مش مفهوم: بيفضل
            ("nul", None),
        ]
        for h, t in rows:
            k.execute(text("INSERT INTO sent_alerts VALUES (:h, :t)"), {"h": h, "t": t})
    return e


NOW = datetime(2026, 12, 2, 12, 0, 0)


def _count(e, table):
    with e.connect() as k:
        return k.execute(text(f"SELECT count(*) FROM {table}")).scalar()


def test_archive_dry_run_changes_nothing(eng, tmp_path, capsys):
    f = str(tmp_path / "a.csv")
    assert dm.archive_alerts(eng, 365, f, False, False, now=NOW) == 0
    assert _count(eng, "sent_alerts") == 5 and not os.path.exists(f)
    assert "DRY-RUN" in capsys.readouterr().out


def test_archive_apply_needs_backup_flag(eng, tmp_path):
    f = str(tmp_path / "a.csv")
    assert dm.archive_alerts(eng, 365, f, True, False, now=NOW) == 2
    assert _count(eng, "sent_alerts") == 5 and not os.path.exists(f)


def test_archive_deletes_only_old_rows_and_keeps_a_matching_file(eng, tmp_path):
    f = str(tmp_path / "a.csv")
    assert dm.archive_alerts(eng, 365, f, True, True, now=NOW) == 0
    rows = list(csv.reader(open(f, encoding="utf-8")))
    assert rows == [
        ["alert_hash", "sent_at"],
        ["a1", "2024-01-05T10:00:00"],
        ["a2", "2025-06-01T10:00:00"],
    ]
    with eng.connect() as k:
        left = {r[0] for r in k.execute(text("SELECT alert_hash FROM sent_alerts"))}
    assert left == {"a3", "bad", "nul"}
    assert _count(eng, "tbill_purchases") == 1  # الدفتر ما اتلمسش
    assert (
        dm.archive_alerts(eng, 365, f, True, True, now=NOW) == 0
    )  # تاني: مفيش حاجة قديمة


def test_archive_refuses_to_overwrite_existing_file(eng, tmp_path):
    f = tmp_path / "a.csv"
    f.write_text("x")
    assert dm.archive_alerts(eng, 365, str(f), True, True, now=NOW) == 2
    assert _count(eng, "sent_alerts") == 5 and f.read_text() == "x"


def test_pooler_url_and_missing_uri_are_refused(monkeypatch):
    monkeypatch.delenv("POSTGRES_URI", raising=False)
    with pytest.raises(SystemExit):
        dm.make_engine("")
    with pytest.raises(SystemExit):
        dm.make_engine("postgresql://u:p@ep-x-pooler.eu.neon.tech/db")
    assert (
        dm.make_engine("postgresql://u:p@h/db").url.drivername == "postgresql+psycopg2"
    )


@pytest.mark.skipif(not LOCAL_PG, reason="needs a LOCAL PostgreSQL test database")
def test_vacuum_ledger_on_real_postgres_keeps_every_row():
    import ledger

    e = dm.make_engine()
    # صاحب الدفتر: الدور على Postgres الحقيقي محجوب بـ RLS، ومن غير حساب في
    # جدول accounts الدفتر بيرفض يقرا (وده السلوك الصح). الاختبار بيزرع الحساب
    # اللي محتاجه بنفسه بدل ما يعتمد على حالة من بره.
    with e.begin() as k:
        k.execute(
            text(
                "insert into accounts (id, google_sub, email, name, state, is_admin)"
                " values (:i, 'test-admin', 'admin@test.invalid', 'Test Admin', 'active', true)"
                " on conflict (id) do nothing"
            ),
            {"i": support.ADMIN_ACCOUNT},
        )
    store = ledger.LedgerStore(account_id=support.ADMIN_ACCOUNT)
    ids = []
    from datetime import date

    from tests.test_ledger_v19 import _bill  # noqa: PLC0415

    try:
        for i in range(30):
            r = _bill(date(2026, 1, 1 + i % 28), 91)
            r["note"] = "n" * 100
            r.pop("id", None)
            ids.append(store.add(r))
        for rnd in range(5):
            for i in ids:
                store.update_row(i, {"note": "n" * 100 + str(rnd)})
        assert dm.vacuum_ledger(e, False, False) == 0
        assert dm.vacuum_ledger(e, True, False) == 2
        assert dm.vacuum_ledger(e, True, True) == 0
    finally:
        # التنظيف حوالين الإدخال نفسه: لو الاختبار اتقطع في النص (Ctrl-C، timeout،
        # استثناء في أول إدخال) مفيش فواتير وهمية تفضل في الدفتر الحقيقي.
        if ids:
            with e.begin() as k:
                k.execute(
                    text("DELETE FROM tbill_purchases WHERE id = ANY(:i)"), {"i": ids}
                )


# ---------------------------------------------------------------------------
# محاولات ملء القاعدة: كل مسار كتابة لازم يفضل محدود
# ---------------------------------------------------------------------------
def _require_backup_toolchain():
    """gpg وpg_dump 17+ وpsql لازم يكونوا موجودين فعلاً.

    قبل كده كان الاختبار بيتخطى (skip) لو pg_dump أقدم من 17، فالـ CI كان يفضل
    أخضر وهو مش مجرب النسخ الاحتياطي ولا مرة. دلوقتي بيفشل برسالة تقول بالظبط
    إيه الناقص وإزاي يتثبت (الـ CI بيثبت postgresql-client-17).
    """
    missing = [b for b in ("gpg", "pg_dump", "psql") if not shutil.which(b)]
    if missing:
        pytest.fail(
            "backup toolchain missing: %s. Install gpg and PostgreSQL client 17 "
            "(postgresql-client-17) and put its bin directory on PATH."
            % ", ".join(missing)
        )
    ver = subprocess.run(
        ["pg_dump", "--version"], capture_output=True, text=True
    ).stdout
    found = re.search(r"(\d+)", ver)
    if not found or int(found.group(1)) < 17:
        pytest.fail(
            "pg_dump 17+ is required, found: %s. Install postgresql-client-17 "
            "(see .github/workflows/quality_check.yml) and put "
            "/usr/lib/postgresql/17/bin on PATH." % (ver.strip() or "unknown")
        )


def test_ledger_row_cap_blocks_new_rows_and_never_touches_old_ones(monkeypatch):
    import datetime as dt

    import ledger

    e = support.ledger_engine()
    store = ledger.LedgerStore(e)
    monkeypatch.setattr(C, "LEDGER_MAX_ROWS", 5)
    d = dt.date(2026, 1, 1)
    base = dict(
        created_on=d,
        face_value=1000.0,
        yield_rate=27.0,
        tenor_days=91,
        tax_rate=0.2,
        purchase_price=900.0,
        gross_return=100.0,
        tax_amount=20.0,
        issue_date=d,
        maturity_date=d + dt.timedelta(days=91),
        note="n",
    )
    for _ in range(5):
        store.add(base)
    before = store.list_all()
    for _ in range(50):  # محاولة إغراق
        with pytest.raises(ValueError, match="LEDGER_MAX_ROWS"):
            store.add(base)
    assert store.list_all() == before  # لا صف اتزاد ولا اتغير ولا اتمسح


def test_ledger_cap_default_is_far_above_real_use():
    assert C.LEDGER_MAX_ROWS >= 5000


def test_repeated_scrape_saves_do_not_grow_the_table():
    # نفس نمط postgres_manager.save_data: حذف الجلسة ثم إدخالها. 500 تشغيل = نفس عدد الصفوف.
    e = create_engine("sqlite://")
    with e.begin() as k:
        k.execute(
            text(
                "CREATE TABLE t (tenor INTEGER NOT NULL, y REAL, session_date TEXT NOT NULL, PRIMARY KEY (tenor, session_date))"
            )
        )
        for _ in range(500):
            k.execute(text("DELETE FROM t WHERE session_date IN ('01/12/2026')"))
            k.execute(
                text("INSERT INTO t VALUES (:t, 1.0, '01/12/2026')"),
                [{"t": t} for t in (91, 182, 273, 364)],
            )
    assert _count(e, "t") == 4


def test_same_alert_marked_1000_times_is_one_row(tmp_path):
    import update_data

    e = create_engine("sqlite://")
    support.ensure_sent_alerts(e)
    m = update_data.AlertManager(cache_file=tmp_path / "c.json", engine=e)
    alert = {
        "tenor": 91,
        "latest_date": "01/12/2026",
        "previous_date": "24/11/2026",
        "change_percent": 0.75,
    }
    for _ in range(1000):
        m.mark_sent(alert)
    assert _count(e, "sent_alerts") == 1
    # ملف التنبيهات المحلي كمان محدود (بيتنضف بعد 24 ساعة)
    assert len(m.cache["alerts"]) == 1


def test_failure_counter_upserts_stay_one_row(tmp_path):
    import update_data

    e = create_engine("sqlite://")
    support.ensure_update_state(e)
    c = update_data.FailureTracker(engine=e, state_file=tmp_path / "s.json")
    for i in range(2000):
        c._db_set(i % 5)
    assert _count(e, "update_state") == 1


@pytest.mark.skipif(not LOCAL_PG, reason="needs a LOCAL PostgreSQL test database")
def test_archive_without_shrink_frees_nothing_and_with_shrink_gives_space_back(
    tmp_path,
):
    e = dm.make_engine()
    with e.begin() as c:
        c.execute(text("DROP TABLE IF EXISTS sent_alerts"))
        c.execute(
            text(
                "CREATE TABLE sent_alerts (alert_hash VARCHAR(64) PRIMARY KEY, sent_at VARCHAR(40))"
            )
        )
        c.execute(
            text(
                "INSERT INTO sent_alerts SELECT md5(g::text), '2020-01-01T00:00:00' "
                "FROM generate_series(1, 200000) g"
            )
        )
        c.execute(text("ALTER TABLE sent_alerts SET (autovacuum_enabled = false)"))

    def size():
        with e.connect() as c:
            return c.execute(
                text("SELECT pg_total_relation_size('sent_alerts')")
            ).scalar()

    big = size()
    assert dm.archive_alerts(e, 365, str(tmp_path / "a.csv"), True, True) == 0
    assert size() >= big * 0.9  # الحذف لوحده مابيرجّعش مساحة
    # جولة تانية بصفوف جديدة مع shrink: المساحة ترجع
    with e.begin() as c:
        c.execute(
            text(
                "INSERT INTO sent_alerts SELECT md5(g::text), '2020-01-01T00:00:00' "
                "FROM generate_series(1, 200000) g"
            )
        )
    assert (
        dm.archive_alerts(e, 365, str(tmp_path / "c.csv"), True, True, shrink=True) == 0
    )
    assert size() < big * 0.1
    with open(tmp_path / "c.csv", encoding="utf-8") as f:
        assert sum(1 for _ in f) - 1 == 200000
    with e.begin() as c:
        c.execute(text("DROP TABLE IF EXISTS sent_alerts"))


@pytest.mark.skipif(not LOCAL_PG, reason="needs a LOCAL PostgreSQL test database")
def test_backup_script_raises_storage_alert_on_a_really_filled_database(tmp_path):
    _require_backup_toolchain()
    e = dm.make_engine()
    with e.begin() as c:
        c.execute(text("DROP TABLE IF EXISTS fill_test"))
        c.execute(
            text(
                "CREATE TABLE fill_test AS SELECT g, md5(g::text) m FROM generate_series(1, 200000) g"
            )
        )
        c.execute(
            text("CREATE TABLE IF NOT EXISTS tbill_purchases (id SERIAL PRIMARY KEY)")
        )
    with e.connect() as c:  # بعد الـ commit: الحجم الحقيقي
        size_mb = c.execute(
            text("SELECT sum(pg_database_size(datname))/1048576 FROM pg_database")
        ).scalar()
    try:
        bare = tmp_path / "bk.git"
        subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
        w = tmp_path / "w"
        subprocess.run(
            ["git", "clone", "-q", str(bare), str(w)], check=True, capture_output=True
        )
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "i",
            ],
            cwd=w,
            check=True,
        )
        subprocess.run(
            ["git", "push", "-q", "origin", "HEAD"],
            cwd=w,
            check=True,
            capture_output=True,
        )

        def run(limit, dow):
            out = tmp_path / f"out{limit}{dow}"
            env = dict(
                os.environ,
                BACKUP_PASSPHRASE="x",
                BACKUP_REPO_URL=f"file://{bare}",
                GITHUB_OUTPUT=str(out),
                STORAGE_LIMIT_MB=str(limit),
                DOW=str(dow),
                MAX_AGE_DAYS="0",
            )
            r = subprocess.run(
                ["bash", os.path.join(ROOT, "scripts", "db_backup.sh")],
                env=env,
                capture_output=True,
                text=True,
            )
            return r.stdout, (out.read_text() if out.exists() else "")

        # حد صغير بالنسبة للحجم الحقيقي: critical كل يوم، والنسخة الاحتياطية لسه بتنجح
        out, gh = run(int(size_mb * 100 / 90) + 1, 1)  # حجمنا = ~90% من الحد
        assert "ALERT storage critical" in out and "size_level=critical" in gh
        assert "PASS encrypted backup restored and row-matched" in out
        out, gh = run(int(size_mb * 100 / 75) + 1, 1)  # ~75%: تحذير بس يوم الأحد
        assert "ALERT" not in out and gh == ""
        out, gh = run(int(size_mb * 100 / 75) + 1, 7)
        assert "ALERT storage warn" in out and "size_level=warn" in gh
        out, gh = run(100000, 7)  # القاعدة صغيرة جدًا بالنسبة للحد: مفيش تنبيه
        assert "ALERT" not in out and gh == ""
    finally:
        with e.begin() as c:
            c.execute(text("DROP TABLE IF EXISTS fill_test"))


def test_backup_script_refuses_a_file_github_would_block():
    sh = _src("scripts", "db_backup.sh")
    assert "99614720" in sh and "GitHub blocks files over 100 MB" in sh
    # الفحص قبل أي commit أو push
    assert sh.index("99614720") < sh.index("git push")


def test_backup_script_measures_all_databases_with_a_safe_fallback():
    sh = _src("scripts", "db_backup.sh")
    assert "sum(pg_database_size(datname))" in sh and "from pg_database" in sh
    assert sh.count("|| true") >= 2  # كل استعلام حجم مش بيوقف النسخ لو فشل
    assert "current_database()" in sh  # البديل لو الجمع فشل


@pytest.mark.skipif(not LOCAL_PG, reason="needs a LOCAL PostgreSQL test database")
def test_storage_size_counts_all_databases_and_falls_back_to_current(tmp_path):
    _require_backup_toolchain()
    e = dm.make_engine()
    with e.connect() as c:
        total = c.execute(
            text("SELECT sum(pg_database_size(datname))/1048576 FROM pg_database")
        ).scalar()
        cur = c.execute(
            text("SELECT pg_database_size(current_database())/1048576")
        ).scalar()
    assert total > cur  # فيه قواعد تانية (template0/1, postgres) بتتحسب

    def storage_line(shim: bool):
        env = dict(
            os.environ,
            BACKUP_PASSPHRASE="x",
            BACKUP_REPO_URL="file:///nonexistent",
            STORAGE_LIMIT_MB="100000",
        )
        if shim:  # psql مزيف بيفشل في استعلام الجمع بس، ويشغّل الحقيقي في الباقي
            real = shutil.which("psql")
            fake = tmp_path / "bin"
            fake.mkdir(exist_ok=True)
            (fake / "psql").write_text(
                '#!/bin/bash\ncase "$*" in *"from pg_database"*) exit 1;; esac\nexec '
                + real
                + ' "$@"\n'
            )
            (fake / "psql").chmod(0o755)
            env["PATH"] = f"{fake}:{env['PATH']}"
        r = subprocess.run(
            ["bash", os.path.join(ROOT, "scripts", "db_backup.sh")],
            env=env,
            capture_output=True,
            text=True,
        )
        m = re.search(r"INFO storage (\d+) MB", r.stdout)
        assert m, r.stdout + r.stderr  # الفحص بيطبع الحجم قبل ما يوصل لأي خطوة نسخ
        return int(m.group(1))

    assert abs(storage_line(False) - int(total)) <= 2
    assert (
        abs(storage_line(True) - int(cur)) <= 2
    )  # الجمع فشل: القاعدة الحالية بس، والسكريبت كمل


def test_two_writers_of_the_same_new_session_both_succeed(tmp_path, monkeypatch):
    """The loser of a duplicate-session race retries once instead of failing."""
    import threading
    import time

    import pandas as pd
    from sqlalchemy import event

    pgserver = pytest.importorskip("pgserver")
    srv = pgserver.get_server(tmp_path / "pg", cleanup_mode="stop")
    # A server that did not start used to leave this test proving nothing: the
    # body below is the only place the two writers meet. It is asserted here,
    # so a cluster that is not there fails loudly instead of reporting a green
    # race that never ran.
    uri = srv.get_uri()
    with create_engine(db_access.psycopg2_url(uri)).connect() as conn:
        assert conn.execute(text("SELECT 1")).scalar() == 1, "pgserver is not up"
    monkeypatch.setenv("POSTGRES_URI", uri)
    support.ensure_cbe_table(create_engine(db_access.psycopg2_url(uri)))
    import postgres_manager as pm

    pm.dispose_shared_engines()
    store = pm.PostgresDBManager()

    def frame(value):
        return pd.DataFrame(
            {
                "tenor": [91, 182, 273, 364],
                "yield": [value] * 4,
                "session_date": ["13/12/2026"] * 4,
                "scrape_date": [pd.Timestamp.utcnow()] * 4,
            }
        )

    # Both writers have to be inside the DELETE at the same moment, or the test
    # proves nothing: two sequential writes always agree with each other. The
    # barrier makes the overlap a fact the test can assert.
    together = threading.Barrier(2, timeout=10)
    overlapped = []

    def slow(conn, cursor, statement, parameters, context, executemany):
        if statement.lstrip().upper().startswith("DELETE"):
            try:
                together.wait()
                overlapped.append(True)
            except threading.BrokenBarrierError:
                pass
            time.sleep(1.5)

    event.listen(store.engine, "before_cursor_execute", slow)
    errors = []

    def write(value):
        try:
            store.save_data(frame(value))
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=write, args=(v,)) for v in (10.0, 20.0)]
    try:
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        event.remove(store.engine, "before_cursor_execute", slow)
        with store.engine.connect() as conn:
            rows = conn.execute(
                text("SELECT yield FROM cbe_t_bills WHERE session_date = :s"),
                {"s": "13/12/2026"},
            ).fetchall()
    finally:
        pm.dispose_shared_engines()
        srv.cleanup()

    assert overlapped == [True, True], "the two writers never overlapped"
    assert errors == []
    assert len(rows) == 4
    assert len({r[0] for r in rows}) == 1


# ---------------- F1: السحب الناقص مش بيمسح آجال متخزنة ----------------
def _frame(tenors, session="20/11/2026"):
    import pandas as pd

    return pd.DataFrame(
        {
            C.TENOR_COLUMN_NAME: tenors,
            C.YIELD_COLUMN_NAME: [25.0] * len(tenors),
            C.SESSION_DATE_COLUMN_NAME: [session] * len(tenors),
            C.DATE_COLUMN_NAME: ["2026-11-20 10:00:00"] * len(tenors),
        }
    )


def _sqlite(tmp_path):
    import db_manager as dbm

    return dbm.SQLiteDBManager(str(tmp_path / "partial.db"))


def test_partial_scrape_does_not_delete_the_missing_tenors(tmp_path):
    from scrape_guards import PartialScrapeError

    store = _sqlite(tmp_path)
    store.save_data(_frame([91, 182, 273, 364]))
    with pytest.raises(PartialScrapeError) as caught:
        store.save_data(_frame([91, 182]))
    assert "273" in str(caught.value) and "364" in str(caught.value)

    kept = store.load_all_historical_data()
    assert sorted(kept[C.TENOR_COLUMN_NAME].tolist()) == [91, 182, 273, 364]


def test_a_complete_scrape_still_saves(tmp_path):
    store = _sqlite(tmp_path)
    store.save_data(_frame([91, 182]))
    store.save_data(_frame([91, 182, 273, 364]))
    saved = store.load_all_historical_data()
    assert sorted(saved[C.TENOR_COLUMN_NAME].tolist()) == [91, 182, 273, 364]


def test_a_new_tenor_is_not_a_partial_scrape(tmp_path):
    store = _sqlite(tmp_path)
    store.save_data(_frame([91, 182]))
    store.save_data(_frame([91, 182, 364]))  # أجل جديد: بيتحفظ عادي
    saved = store.load_all_historical_data()
    assert sorted(saved[C.TENOR_COLUMN_NAME].tolist()) == [91, 182, 364]


def test_a_partial_scrape_sends_one_alarm(tmp_path, monkeypatch):
    import update_data

    sent = []
    monkeypatch.setattr(
        update_data,
        "_telegram_alarm",
        lambda kind, text, severity="critical": sent.append((kind, text, severity)),
    )
    store = _sqlite(tmp_path)
    store.save_data(_frame([91, 182, 273, 364]))
    from scrape_guards import PartialScrapeError

    with pytest.raises(PartialScrapeError):
        store.save_data(_frame([91, 182]))
    assert [k for k, _, _ in sent] == ["partial_scrape"]
    assert "273" in sent[0][1]


@pytest.mark.skipif(not LOCAL_PG, reason="needs a LOCAL PostgreSQL test database")
def test_backup_state_file_describes_the_dump_even_if_the_ledger_changes(tmp_path):
    """البصمة المكتوبة في state.txt لازم توصف اللي جوه الملف فعلًا.

    قبل كده البصمة كانت بتتاخد قبل pg_dump، فأي كتابة في الدفتر في النص كانت بتخلي
    state.txt يوصف حالة تانية غير اللي في الـ dump، وrestore_drill يبلّغ FAIL كذاب
    (مراجعة 2026-12-09). الاختبار بيعمل الكتابة دي بنفسه: pg_dump شيم بيضيف صف مرة
    واحدة قبل ما ينفّذ النسخ الحقيقي.
    """
    _require_backup_toolchain()
    base = dm.make_engine()
    dbname = "bk_fp_test"
    with base.connect().execution_options(isolation_level="AUTOCOMMIT") as c:
        c.execute(text(f'DROP DATABASE IF EXISTS "{dbname}"'))
        c.execute(text(f'CREATE DATABASE "{dbname}"'))
    scratch_uri = (
        base.url.set(database=dbname)
        .render_as_string(hide_password=False)
        .replace("postgresql+psycopg2://", "postgresql://")
    )
    e = create_engine(db_access.psycopg2_url(scratch_uri))
    try:
        with e.begin() as c:
            c.execute(
                text("CREATE TABLE tbill_purchases (id SERIAL PRIMARY KEY, note TEXT)")
            )
            c.execute(text("INSERT INTO tbill_purchases (note) VALUES ('a'), ('b')"))

        real_pg_dump = shutil.which("pg_dump")
        assert real_pg_dump
        shim = tmp_path / "bin"
        shim.mkdir()
        marker = tmp_path / "inserted"
        dump_shim = shim / "pg_dump"
        dump_shim.write_text(
            "#!/usr/bin/env bash\n"
            f'if [ "$1" != "--version" ] && [ ! -f "{marker}" ]; then\n'
            f'  : > "{marker}"\n'
            '  psql "$POSTGRES_URI" -Atc "insert into tbill_purchases (note)'
            " values ('mid-dump')\" >/dev/null\n"
            "fi\n"
            f'exec "{real_pg_dump}" "$@"\n'
        )
        dump_shim.chmod(0o755)

        bare = tmp_path / "bk.git"
        subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
        w = tmp_path / "w"
        subprocess.run(
            ["git", "clone", "-q", str(bare), str(w)], check=True, capture_output=True
        )
        subprocess.run(
            [
                "git",
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "i",
            ],
            cwd=w,
            check=True,
        )
        subprocess.run(
            ["git", "push", "-q", "origin", "HEAD"],
            cwd=w,
            check=True,
            capture_output=True,
        )

        env = dict(
            os.environ,
            POSTGRES_URI=scratch_uri,
            BACKUP_PASSPHRASE="x",
            BACKUP_REPO_URL=f"file://{bare}",
            MAX_AGE_DAYS="0",
            PATH=f"{shim}:{os.environ['PATH']}",
        )
        env.pop("GITHUB_OUTPUT", None)
        r = subprocess.run(
            ["bash", os.path.join(ROOT, "scripts", "db_backup.sh")],
            env=env,
            capture_output=True,
            text=True,
        )
        assert r.returncode == 0, r.stdout + r.stderr
        assert "PASS encrypted backup restored and row-matched" in r.stdout

        state = subprocess.run(
            ["git", "--git-dir", str(bare), "show", "HEAD:state.txt"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()[0]
        # The dump uses the exported snapshot from before the pg_dump shim inserted row 3.
        with e.connect() as c:
            snapshot_fp = c.execute(
                text(
                    "select count(*)||'-'||coalesce(md5(string_agg(x::text,'|' order by id)),'-') "
                    "from tbill_purchases x where id < 3"
                )
            ).scalar()
            live = c.execute(
                text(
                    "select count(*)||'-'||coalesce(md5(string_agg(x::text,'|' order by id)),'-') "
                    "from tbill_purchases x"
                )
            ).scalar()
        assert state == f"{snapshot_fp}:accounts-table-missing"
        assert state != f"{live}:accounts-table-missing"
        assert state.startswith("2-")
    finally:
        e.dispose()
        with base.connect().execution_options(isolation_level="AUTOCOMMIT") as c:
            c.execute(text(f'DROP DATABASE IF EXISTS "{dbname}" WITH (FORCE)'))


def _all_table_backup_env(tmp_path, uri, corrupt=False, old_psql=False):
    import pgserver

    pg_bin = os.path.join(os.path.dirname(pgserver.__file__), "pginstall", "bin")
    shim = tmp_path / "shim"
    shim.mkdir(exist_ok=True)
    real = shutil.which("pg_dump", path=f"{pg_bin}:{os.environ['PATH']}")
    assert real
    (shim / "pg_dump").write_text(
        "#!/usr/bin/env bash\n"
        'if [ "${1:-}" = "--version" ]; then echo "pg_dump (PostgreSQL) 18.0"; exit 0; fi\n'
        f'exec "{real}" "$@"\n',
        encoding="utf-8",
    )
    (shim / "pg_dump").chmod(0o755)
    for name in ("psql", "pg_restore"):
        tool = shutil.which(name, path=f"{pg_bin}:{os.environ['PATH']}")
        assert tool
        body = f'#!/usr/bin/env bash\nexec "{tool}" "$@"\n'
        if name == "psql" and old_psql:
            # psql 14 prints nothing at all for a -c holding several statements.
            # The shim reproduces exactly that, so the backup script has to work
            # without depending on the client's multi-statement behaviour.
            body = f"""#!/usr/bin/env bash
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then
    if [ "$(printf '%s' "$arg" | tr -cd ';' | wc -c)" -gt 1 ]; then exit 0; fi
  fi
  prev="$arg"
done
exec "{tool}" "$@"
"""
        if name == "pg_restore" and corrupt:
            body = f"""#!/usr/bin/env bash
"{tool}" "$@" || exit $?
if [[ " $* " != *" -l "* ]]; then
 h=""; u=""; d=""
 while [ $# -gt 0 ]; do case "$1" in -h) h="$2"; shift 2;; -U) u="$2"; shift 2;; -d) d="$2"; shift 2;; *) shift;; esac; done
 "{pg_bin}/psql" -X -q -v ON_ERROR_STOP=1 -h "$h" -U "$u" -d "$d" -c 'DELETE FROM public.extra_rows WHERE id=1'
fi
"""
        (shim / name).write_text(body, encoding="utf-8")
        (shim / name).chmod(0o755)
    bare = tmp_path / "backup.git"
    subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True)
    env = dict(
        os.environ,
        PATH=f"{shim}:{pg_bin}:{os.environ['PATH']}",
        POSTGRES_URI=uri,
        BACKUP_PASSPHRASE="test-pass",
        BACKUP_REPO_URL=f"file://{bare}",
        PG_SERVER_BIN=pg_bin,
        MAX_AGE_DAYS="7",
        STORAGE_LIMIT_MB="100000",
        DOW="1",
    )
    env.pop("GITHUB_OUTPUT", None)
    return bare, env


def test_backup_restores_and_compares_every_table_including_accounts(tmp_path):
    import pgserver

    pg_bin = os.path.join(os.path.dirname(pgserver.__file__), "pginstall", "bin")
    version = tmp_path / "version"
    version.mkdir()
    real = shutil.which("pg_dump", path=f"{pg_bin}:{os.environ['PATH']}")
    (version / "pg_dump").write_text(
        '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "pg_dump (PostgreSQL) 18"; exit 0; fi\nexec "'
        + real
        + '" "$@"\n'
    )
    (version / "pg_dump").chmod(0o755)
    srv = pgserver.get_server(tmp_path / "pg", cleanup_mode="delete")
    engine = create_engine(db_access.psycopg2_url(srv.get_uri("postgres")))
    try:
        with engine.begin() as c:
            c.execute(
                text("create table tbill_purchases(id integer primary key,note text)")
            )
            c.execute(text("insert into tbill_purchases values(1,'bill')"))
            c.execute(text("create table accounts(id integer primary key,email text)"))
            c.execute(text("insert into accounts values(1,'owner@example.test')"))
            c.execute(
                text("create table extra_rows(id integer primary key,value text)")
            )
            c.execute(text("insert into extra_rows values(1,'a')"))
        bare, env = _all_table_backup_env(tmp_path, srv.get_uri("postgres"))
        env["PATH"] = f"{version}:{env['PATH']}"
        cmd = ["bash", os.path.join(ROOT, "scripts", "db_backup.sh")]
        first = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert first.returncode == 0, first.stdout + first.stderr
        assert "3 tables" in first.stdout
        initial = subprocess.run(
            ["git", "--git-dir", str(bare), "rev-parse", "HEAD"],
            check=True,
            text=True,
            capture_output=True,
        ).stdout.strip()
        same = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert same.returncode == 0, (
            same.stdout + same.stderr and "every table matches" in same.stdout
        )
        with engine.begin() as c:
            c.execute(text("update extra_rows set value='changed' where id=1"))
        newer = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert newer.returncode == 0, newer.stdout + newer.stderr
        assert "retained archive differs" in newer.stdout
        assert (
            subprocess.run(
                ["git", "--git-dir", str(bare), "rev-parse", "HEAD"],
                check=True,
                text=True,
                capture_output=True,
            ).stdout.strip()
            != initial
        )
        bad = tmp_path / "bad"
        bad.mkdir()
        badrepo, badenv = _all_table_backup_env(
            bad, srv.get_uri("postgres"), corrupt=True
        )
        badenv["PATH"] = f"{version}:{badenv['PATH']}"
        result = subprocess.run(cmd, env=badenv, capture_output=True, text=True)
        assert result.returncode != 0 and "row-for-row" in result.stdout
        assert (
            subprocess.run(
                ["git", "--git-dir", str(badrepo), "rev-parse", "--verify", "HEAD"],
                capture_output=True,
            ).returncode
            != 0
        )
    finally:
        engine.dispose()
        srv.cleanup_mode = "stop"


def test_backup_verifies_every_table_with_a_psql14_client(tmp_path):
    """The manifest must not depend on psql printing multi-statement -c output.

    On client 14 a `-c "BEGIN ...; SELECT ...; ROLLBACK;"` prints nothing, so the
    old script produced an empty manifest and "verified" zero tables - a backup
    that reports success while comparing nothing. The snapshot queries go through
    stdin now, and this runs the whole backup against a client that behaves like
    14 to prove it.
    """
    import pgserver

    pg_bin = os.path.join(os.path.dirname(pgserver.__file__), "pginstall", "bin")
    version = tmp_path / "version"
    version.mkdir()
    real = shutil.which("pg_dump", path=f"{pg_bin}:{os.environ['PATH']}")
    (version / "pg_dump").write_text(
        '#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "pg_dump (PostgreSQL) 18"; exit 0; fi\nexec "'
        + real
        + '" "$@"\n'
    )
    (version / "pg_dump").chmod(0o755)
    srv = pgserver.get_server(tmp_path / "pg", cleanup_mode="delete")
    engine = create_engine(db_access.psycopg2_url(srv.get_uri("postgres")))
    try:
        with engine.begin() as c:
            c.execute(
                text("create table tbill_purchases(id integer primary key,note text)")
            )
            c.execute(text("insert into tbill_purchases values(1,'bill')"))
            c.execute(text("insert into tbill_purchases values(2,'bill two')"))
            c.execute(text("create table accounts(id integer primary key,email text)"))
            c.execute(text("insert into accounts values(1,'owner@example.test')"))
        bare, env = _all_table_backup_env(
            tmp_path, srv.get_uri("postgres"), old_psql=True
        )
        env["PATH"] = f"{version}:{env['PATH']}"
        cmd = ["bash", os.path.join(ROOT, "scripts", "db_backup.sh")]
        first = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert first.returncode == 0, first.stdout + first.stderr
        assert "2 tables" in first.stdout
        # The fingerprint is real, not an empty string: it carries the row count.
        state = subprocess.run(
            ["git", "--git-dir", str(bare), "show", "HEAD:state.txt"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.splitlines()[0]
        assert state.startswith("2-"), state
        same = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert same.returncode == 0, same.stdout + same.stderr
        assert "every table matches" in same.stdout
        with engine.begin() as c:
            c.execute(text("update tbill_purchases set note='changed' where id=2"))
        newer = subprocess.run(cmd, env=env, capture_output=True, text=True)
        assert newer.returncode == 0, newer.stdout + newer.stderr
        assert "retained archive differs" in newer.stdout
    finally:
        engine.dispose()
        srv.cleanup_mode = "stop"
