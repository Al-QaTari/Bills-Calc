# tests/test_extra_coverage.py
"""تغطية إضافية: الأدوات المساعدة، تواريخ العطاءات، الكاش، والتنبيهات."""

import os
import subprocess
import sys
from datetime import datetime, timedelta

import pandas as pd
import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from utils import format_currency, prepare_arabic_text
from ui.home_page import get_next_auction_date, format_countdown

# ---------- utils ----------


def test_format_currency_basic():
    assert format_currency(1234567.891) == "1,234,567.89 جنيه"
    assert format_currency(-50.5) == "-50.50 جنيه"
    assert format_currency(None) == "- جنيه"
    assert format_currency(0) == "0.00 جنيه"


def test_prepare_arabic_text():
    assert prepare_arabic_text("أذون") == "أذون"
    assert prepare_arabic_text(123) == "123"


# ---------- مواعيد العطاءات ----------


@pytest.mark.parametrize(
    "day,expected_weekday",
    [
        (datetime(2026, 11, 25), 3),  # الأربعاء -> الخميس
        (datetime(2026, 11, 26), 3),  # الخميس نفسه
        (datetime(2026, 11, 27), 6),  # الجمعة -> الأحد
        (datetime(2026, 11, 28), 6),  # السبت -> الأحد
        (datetime(2026, 11, 22), 6),  # الأحد نفسه
        (datetime(2026, 11, 23), 3),  # الاثنين -> الخميس
    ],
)
def test_next_auction_date(day, expected_weekday):
    nxt, name = get_next_auction_date(day)
    assert nxt.weekday() == expected_weekday
    assert name == ("الخميس" if expected_weekday == 3 else "الأحد")
    assert nxt.date() >= day.date()
    assert (nxt.date() - day.date()).days <= 4


def test_format_countdown():
    assert format_countdown(timedelta(days=1, hours=2)) == "1 يوم و 2 ساعة"
    assert format_countdown(timedelta(hours=5)) == "5 ساعة"
    assert format_countdown(timedelta(minutes=30)) == "30 دقيقة"
    assert format_countdown(timedelta(seconds=10)) == "قريباً جداً"


# ---------- الكاش بدون redis ----------


def test_enhanced_cache_without_redis_is_safe():
    from enhanced_cache import EnhancedCache

    cache = EnhancedCache(redis_client=None, key_prefix="t")
    assert cache.get("df_latest") is None
    assert cache.set("df_latest", pd.DataFrame({"a": [1]})) is False
    assert cache.invalidate("df_latest") is False
    assert cache.exists("df_latest") is False


# ---------- AlertManager في update_data ----------


def test_alert_manager_dedupe_and_expiry(tmp_path, monkeypatch):
    import update_data

    mgr = update_data.AlertManager(cache_file=tmp_path / "a.json")
    alert = {
        "tenor": 357,
        "latest_yield": 26.165,
        "previous_yield": 25.7,
        "change_percent": 1.81,
        "direction": "زيادة",
        "latest_date": "2026-11-19",
        "previous_date": "2026-10-15",
    }
    assert mgr.is_duplicate(alert) is False
    mgr.mark_sent(alert)
    assert mgr.is_duplicate(alert) is True

    # إدخال قديم (أكثر من 24 ساعة) لا يحجب التنبيه
    h = mgr._generate_hash(alert)
    mgr.cache["alerts"][h]["timestamp"] = "2020-01-01T00:00:00"
    assert mgr.is_duplicate(alert) is False


def test_telegram_check_disabled_by_env(tmp_path, monkeypatch):
    """ALERTS_ENABLED=false => لا فحص ولا إرسال إطلاقًا."""
    import update_data

    monkeypatch.setenv("ALERTS_ENABLED", "false")
    called = []

    class StubDB:
        def check_yield_changes(self, threshold_percent=0.5):
            called.append(1)
            return [{"tenor": 357}]

    update_data._check_and_send_telegram_alerts_blocking(StubDB())
    assert called == []


# ---------- تحميل أحدث بيانات: كل أجل بأحدث جلسة له (سلوك فعلي على SQLite) ----------


def _session_rows(date_str, tenors_yields):
    import constants as C

    d = pd.to_datetime(date_str, dayfirst=True)
    return pd.DataFrame(
        {
            C.DATE_COLUMN_NAME: [d] * len(tenors_yields),
            C.TENOR_COLUMN_NAME: [t for t, _ in tenors_yields],
            C.YIELD_COLUMN_NAME: [y for _, y in tenors_yields],
            C.SESSION_DATE_COLUMN_NAME: [date_str] * len(tenors_yields),
        }
    )


def test_sqlite_load_latest_returns_latest_session_per_tenor(tmp_path):
    """
    جلسة الخميس (182 و357) أقدم من جلسة الأحد (91 و273). لازم الأربعة يظهروا،
    كل واحد بأحدث جلسة ليه، و357 يتعرض 364. ومن غير حد أقصى لعدد الصفوف حتى
    لو التاريخ كبير.
    """
    import constants as C
    from db_manager import SQLiteDBManager

    db = SQLiteDBManager(db_filename=tmp_path / "t.db")
    for i in range(30):  # تاريخ قديم كبير للأجل 91 (جلسات 01/01 لـ 30/01)
        db.save_data(_session_rows(f"{i + 1:02d}/01/2026", [(91, 20.0 + i / 100)]))
    db.save_data(_session_rows("19/11/2026", [(182, 27.192), (357, 25.043)]))
    db.save_data(_session_rows("22/11/2026", [(91, 27.558), (273, 26.758)]))

    latest, _ = db.load_latest_data()
    got = {
        int(r[C.TENOR_COLUMN_NAME]): (
            r[C.YIELD_COLUMN_NAME],
            r[C.SESSION_DATE_COLUMN_NAME],
        )
        for _, r in latest.iterrows()
    }
    assert got == {
        91: (27.558, "22/11/2026"),
        182: (27.192, "19/11/2026"),
        273: (26.758, "22/11/2026"),
        364: (25.043, "19/11/2026"),
    }


# ---------- سكريبت التحديث لا يثبت playwright مع كل تشغيل ----------


def test_update_data_does_not_reinstall_playwright(monkeypatch):
    """بنشغّل main فعليًا ونراقب أي أمر نظام: ممنوع يظهر فيه تثبيت playwright."""
    import asyncio
    import update_data

    launched = []

    def record(*args, **kwargs):
        launched.append(args)
        raise RuntimeError("blocked in test")

    monkeypatch.setattr(subprocess, "run", record)
    monkeypatch.setattr(subprocess, "Popen", record)
    monkeypatch.setattr(os, "system", record)

    def stop(*a, **k):
        raise RuntimeError("stop after env check")

    monkeypatch.setattr(update_data, "_check_required_env_vars", stop)
    try:
        asyncio.run(update_data.main(False))
    except BaseException:  # noqa: BLE001  (main بيرمي بعد الفشل، ده متوقع)
        pass
    assert not [a for a in launched if "playwright" in str(a).lower()]
    assert launched == []
    assert not hasattr(update_data, "_ensure_playwright_is_installed_for_cron")
