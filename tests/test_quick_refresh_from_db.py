"""التحديث السريع = قراءة أحدث بيانات محفوظة من القاعدة بس.

التحديث الشامل (لوحة الأدمن) بيفضل زي ما هو: update_data.py --force-refresh
(موقع البنك المركزي + حفظ + تنبيهات تليجرام).

الاختبارات هنا بتغطي أسوأ الحالات: قاعدة واقعة، قاعدة فاضية، قراءة بطيئة،
قراءة غلط (خطأ)، والقراءة المتزامنة، وإن مفيش أي كتابة في القاعدة.
"""

import pathlib
import time
from datetime import date, datetime, timezone

import pandas as pd
import pytest

import constants as C
import db_refresh
import update_runner

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _read(*parts: str) -> str:
    return ROOT.joinpath(*parts).read_text(encoding="utf-8")


def _wait_done(timeout: float = 10.0) -> dict:
    end = time.time() + timeout
    while time.time() < end and update_runner.is_running():
        time.sleep(0.02)
    return update_runner.get_state()


@pytest.fixture(autouse=True)
def _clean_runner():
    _wait_done()
    update_runner._reset_for_tests()
    yield
    _wait_done()
    update_runner._reset_for_tests()


# ---------------- القراءة من القاعدة ----------------
def _sqlite_store(tmp_path):
    from db_manager import SQLiteDBManager

    return SQLiteDBManager(str(tmp_path / "bills.db"))


def _save_session(store, session_date: str, scrape_at: datetime, yield_value=25.5):
    store.save_data(
        pd.DataFrame(
            {
                C.TENOR_COLUMN_NAME: [91],
                C.YIELD_COLUMN_NAME: [yield_value],
                C.SESSION_DATE_COLUMN_NAME: [session_date],
                C.DATE_COLUMN_NAME: [scrape_at],
            }
        )
    )


def test_reads_the_latest_session_from_the_database(tmp_path):
    store = _sqlite_store(tmp_path)
    _save_session(
        store, "30/11/2026", datetime(2026, 11, 30, 9, 0, tzinfo=timezone.utc)
    )
    _save_session(
        store, "03/12/2026", datetime(2026, 12, 3, 14, 18, tzinfo=timezone.utc)
    )

    snap = db_refresh.read_latest_snapshot(store, shown_session=date(2026, 11, 30))
    assert snap["latest_session"] == "03/12/2026"
    assert snap["latest_session_date"] == date(2026, 12, 3)
    assert snap["newer"] is True


def test_same_session_is_not_reported_as_newer(tmp_path):
    store = _sqlite_store(tmp_path)
    _save_session(
        store, "03/12/2026", datetime(2026, 12, 3, 14, 18, tzinfo=timezone.utc)
    )

    snap = db_refresh.read_latest_snapshot(store, shown_session=date(2026, 12, 3))
    assert snap["latest_session"] == "03/12/2026"
    assert snap["newer"] is False


def test_session_dates_are_compared_as_dates_not_text(tmp_path):
    # 05/01/2026 أحدث من 31/12/2025، مع إنها أصغر لو اتقارنت كنص
    store = _sqlite_store(tmp_path)
    _save_session(
        store, "31/12/2025", datetime(2025, 12, 31, 9, 0, tzinfo=timezone.utc)
    )
    _save_session(store, "05/01/2026", datetime(2026, 1, 5, 9, 0, tzinfo=timezone.utc))

    snap = db_refresh.read_latest_snapshot(store, shown_session=date(2025, 12, 31))
    assert snap["latest_session"] == "05/01/2026"
    assert snap["newer"] is True


def test_empty_database_returns_no_session(tmp_path):
    store = _sqlite_store(tmp_path)
    snap = db_refresh.read_latest_snapshot(store, shown_session=date(2026, 12, 3))
    assert snap["latest_session"] is None and snap["newer"] is False


def test_garbage_session_values_are_ignored():
    assert db_refresh.latest_of([("مش تاريخ",), (None,), ("03/12/2026",)]) == (
        "03/12/2026",
        date(2026, 12, 3),
    )


def test_reader_never_writes_to_the_database(tmp_path):
    store = _sqlite_store(tmp_path)
    _save_session(
        store, "03/12/2026", datetime(2026, 12, 3, 14, 18, tzinfo=timezone.utc)
    )

    from sqlalchemy import text

    def counts():
        with store.engine.connect() as conn:
            bills = conn.execute(
                text(f'SELECT COUNT(*) FROM "{C.TABLE_NAME}"')
            ).scalar()
            tables = [
                r[0]
                for r in conn.execute(
                    text("SELECT name FROM sqlite_master WHERE type='table'")
                ).fetchall()
            ]
        return bills, sorted(tables)

    before = counts()
    db_refresh.read_latest_snapshot(store, shown_session=None)
    assert counts() == before


def test_reader_raises_when_the_database_is_unreachable():
    class Broken:
        @property
        def engine(self):
            raise RuntimeError("db down")

    with pytest.raises(RuntimeError):
        db_refresh.read_latest_snapshot(Broken(), shown_session=None)


def test_reader_raises_when_a_query_fails():
    class FailingEngine:
        def connect(self):
            raise RuntimeError("connection refused")

    class Store:
        engine = FailingEngine()

    with pytest.raises(RuntimeError):
        db_refresh.read_latest_snapshot(Store(), shown_session=None)


# ---------------- التشغيل في الخلفية ----------------
def test_start_db_refresh_returns_immediately_and_never_blocks():
    def slow_read():
        time.sleep(0.6)
        return {"latest_session": "03/12/2026", "newer": False}

    t0 = time.time()
    assert update_runner.start_db_refresh(slow_read) is True
    assert time.time() - t0 < 0.3
    assert update_runner.is_running()
    state = _wait_done()
    assert state["status"] == "success" and state["result"] == "db_same"


def test_start_db_refresh_is_single_flight_with_the_full_update():
    def slow_read():
        time.sleep(0.5)
        return {"latest_session": "03/12/2026"}

    assert update_runner.start_db_refresh(slow_read) is True
    assert update_runner.start_db_refresh(slow_read) is False  # مفيش اتنين في نفس الوقت
    assert update_runner.start(True, kind="full", script="/bin/true") is False
    _wait_done()
    # وبعد ما خلص، الشامل بيبدأ عادي
    assert update_runner.start(True, kind="full", script="/bin/true") is True
    _wait_done()


def test_newer_session_sets_db_newer_and_keeps_detail():
    detail = {
        "latest_session": "04/12/2026",
        "latest_session_date": date(2026, 12, 4),
        "saved_at": datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc),
        "newer": True,
    }
    assert update_runner.start_db_refresh(lambda: dict(detail)) is True
    state = _wait_done()
    assert state["status"] == "success" and state["result"] == "db_newer"
    assert state["detail"]["latest_session"] == "04/12/2026"
    assert state["kind"] == "quick"


def test_empty_database_sets_db_empty():
    assert update_runner.start_db_refresh(lambda: {"latest_session": None}) is True
    state = _wait_done()
    assert state["status"] == "success" and state["result"] == "db_empty"


def test_reader_error_is_reported_as_failure_not_as_no_change():
    def boom():
        raise RuntimeError("connection refused")

    assert update_runner.start_db_refresh(boom) is True
    state = _wait_done()
    assert state["status"] == "failed" and state["result"] == "failed"
    assert "RuntimeError" in state["stderr"] and "connection refused" in state["stderr"]


def test_slow_database_hits_the_timeout_instead_of_spinning_forever():
    def stuck():
        time.sleep(1.5)
        return {"latest_session": "03/12/2026"}

    assert update_runner.start_db_refresh(stuck, timeout=0.2) is True
    state = _wait_done(5)
    assert state["status"] == "timeout" and state["result"] == "failed"


def test_detail_is_reset_between_runs():
    assert (
        update_runner.start_db_refresh(lambda: {"latest_session": "04/12/2026"}) is True
    )
    _wait_done()
    assert update_runner.get_state()["detail"]["latest_session"] == "04/12/2026"
    assert update_runner.start_db_refresh(lambda: {"latest_session": None}) is True
    state = _wait_done()
    assert state["detail"]["latest_session"] is None


# ---------------- الصفحة الرئيسية: مين بيشغّل إيه ----------------
def test_quick_button_reads_the_database_and_never_runs_the_scraper(monkeypatch):
    from ui import home_page

    calls = {}

    def capture_script(**kwargs):
        calls["script"] = kwargs
        return True

    def capture_refresh(fn, **kwargs):
        calls["refresh"] = fn
        return True

    monkeypatch.setattr(update_runner, "start", capture_script)
    monkeypatch.setattr(update_runner, "start_db_refresh", capture_refresh)
    monkeypatch.setattr(home_page.container, "get", lambda _t: object())

    assert home_page.update_data_async(shown_session=date(2026, 12, 3)) is True
    assert "script" not in calls and "refresh" in calls


def test_quick_button_passes_the_session_shown_on_screen(monkeypatch):
    from ui import home_page

    seen = {}
    monkeypatch.setattr(
        db_refresh,
        "read_latest_snapshot",
        lambda store, shown: seen.update(store=store, shown=shown)
        or {"latest_session": None},
    )
    monkeypatch.setattr(
        update_runner, "start_db_refresh", lambda fn, **k: (fn() is not None)
    )
    monkeypatch.setattr(home_page.container, "get", lambda _t: "the-store")

    home_page.update_data_async(shown_session=date(2026, 12, 3))
    assert seen == {"store": "the-store", "shown": date(2026, 12, 3)}


def test_admin_button_still_runs_the_full_script(monkeypatch):
    from ui import home_page

    calls = []
    monkeypatch.setattr(update_runner, "start", lambda **k: calls.append(k) or True)
    assert home_page.update_data_async(force_refresh=True, is_force_update=True)
    assert calls == [{"force_refresh": True, "kind": "full"}]


def test_home_button_handler_passes_the_shown_session():
    src = _read("ui", "home_page.py")
    assert "update_data_async(shown_session=latest_session_date)" in src


def test_quick_refresh_module_has_no_browser_scraper_or_telegram():
    src = _read("db_refresh.py")
    for forbidden in (
        "playwright",
        "cbe_scraper",
        "CbeScraper",
        "AlertManager",
        "requests",
        "subprocess",
        "TELEGRAM",
        "INSERT",
        "UPDATE ",
        "DELETE",
    ):
        assert forbidden not in src, forbidden


def test_full_update_script_is_untouched():
    src = _read("update_data.py")
    assert '"--force-refresh"' in src and "BC_RESULT" in src
    admin = _read("secret_admin_panel.py")
    assert 'update_runner.start(force_refresh=True, kind="full")' in admin


def test_caches_are_cleared_before_the_page_loads_its_data():
    # لو المسح حصل بعد تحميل البيانات، الصفحة بتفضل تعرض القديم في نفس التشغيل
    src = _read("ui", "home_page.py")
    assert src.index("_clear_caches_on_state_change()") < src.index(
        "_cached_latest_data(db_adapter"
    )


# ---------------- الرسائل ----------------
def _msg(**state):
    from ui import home_page

    return home_page._update_result_message(state)


def test_newer_session_message_says_it_appeared_now():
    level, text = _msg(
        status="success",
        kind="quick",
        result="db_newer",
        detail={"latest_session": "04/12/2026"},
    )
    assert level == "success"
    assert "بيانات أحدث" in text and "04/12/2026" in text
    assert "اتجلب" not in text  # مفيش جلب من الموقع في التحديث السريع


def test_same_session_message_says_nothing_is_newer():
    level, text = _msg(
        status="success",
        kind="quick",
        result="db_same",
        detail={"latest_session": "03/12/2026"},
    )
    assert level == "success"
    assert "لا توجد بيانات أحدث" in text and "03/12/2026" in text


def test_empty_database_message_is_an_error():
    level, text = _msg(status="success", kind="quick", result="db_empty")
    assert level == "error" and "لا توجد عطاءات محفوظة" in text


def test_quick_failure_message_hides_the_technical_details(caplog):
    with caplog.at_level("ERROR"):
        level, text = _msg(
            status="failed", kind="quick", stderr="Traceback: psycopg2.OperationalError"
        )
    assert level == "error" and "تعذّرت القراءة" in text
    assert "Traceback" not in text and "psycopg2" not in text
    assert "psycopg2" in caplog.text  # التفاصيل في السجل بس


def test_quick_timeout_message_is_an_error():
    level, text = _msg(status="timeout", kind="quick")
    assert level == "error" and "لم تستجب" in text


def test_full_update_messages_are_unchanged():
    level, text = _msg(status="success", kind="full", result="new_data")
    assert level == "success" and "تم جلب عطاء جديد من موقع البنك المركزي" in text
    level, text = _msg(status="success", kind="full", result="no_new_data")
    assert level == "success" and "لا يوجد عطاء جديد" in text
    level, text = _msg(status="timeout", kind="full")
    assert level == "error" and "انتهت مهلة" in text


def test_quick_button_turns_green_only_when_the_database_has_something_newer(
    monkeypatch,
):
    from ui import home_page

    class _Session(dict):
        def __getattr__(self, name):
            return self[name]

        def __setattr__(self, name, value):
            self[name] = value

    fake_session = _Session(update_seen_run=3)
    monkeypatch.setattr(home_page.st, "session_state", fake_session)
    state = {
        "status": "success",
        "run_id": 4,
        "kind": "quick",
        "result": "db_newer",
        "detail": {"latest_session": "04/12/2026"},
    }
    monkeypatch.setattr(home_page.update_runner, "get_state", lambda: dict(state))
    monkeypatch.setattr(home_page, "_update_result_message", lambda s: ("success", "x"))
    monkeypatch.setattr(home_page, "_clear_live_caches", lambda: None)
    monkeypatch.setattr(home_page, "notify", lambda *a, **k: None)

    home_page.render_update_status()
    assert fake_session["update_label"]["result"] == "new"

    state["run_id"] = 5
    state["result"] = "db_same"
    home_page.render_update_status()
    assert fake_session["update_label"]["result"] == "none"
