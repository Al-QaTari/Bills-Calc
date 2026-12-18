"""v20: اختبارات الضغط والفشل: دفتر كبير، جلسات، دخول/خروج، قاعدة واقعة، باسورد ناقص، سكريبت التنبيه."""

import os
import re
import sys
import time
from datetime import date, timedelta

import pytest
from sqlalchemy import create_engine
from streamlit.testing.v1 import AppTest

import ledger
from tests import support
from tests.test_ledger_v19 import _bill, _with_id

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts"))
TODAY = date(2026, 11, 27)


def _many(n):
    rows = []
    for i in range(n):
        issue = date(2024, 1, 1) + timedelta(days=i % 900)
        days = (91, 182, 273, 364)[i % 4]
        extra = {}
        if i % 3 == 0:
            extra = dict(
                actual_credit_date=issue + timedelta(days=days),
                actual_tax_debit=100.0,
                actual_purchase_debit=2_800_000.0,
                actual_purchase_debit_date=issue,
                actual_fees=50.0,
            )
        rows.append(_bill(issue, days, **extra))
    return _with_id(rows)


def test_big_ledger_5000_bills_is_fast_and_capped():
    rows = _many(5000)
    t0 = time.time()
    top = ledger.top_summary(rows, TODAY)
    items = ledger.timeline_items(rows, TODAY)
    capped, hidden = ledger.cap_timeline(items)
    ledger.rows_to_csv(rows)
    rep = ledger.annual_report(rows, 2026, None)
    ledger.report_to_csv(rep)
    assert time.time() - t0 < 30
    assert top["open_count"] > 0
    assert len(capped) <= 100 and hidden == 5000 - len(capped)


def test_big_ledger_roundtrip_sqlite_1000_rows():
    store = ledger.LedgerStore(engine=support.ledger_engine())
    for r in _many(1000):
        r.pop("id")
        store.add(r)
    t0 = time.time()
    for _ in range(20):  # reruns متكررة
        assert len(store.list_all()) == 1000
    assert time.time() - t0 < 30


def test_cap_timeline_small_ledger_untouched():
    items = ledger.timeline_items(_many(10), TODAY)
    capped, hidden = ledger.cap_timeline(items)
    assert hidden == 0 and len(capped) == 10


def test_the_lockout_is_stored_and_survives_a_restart(monkeypatch):
    """القفل بقى في المخزن: مخزن جديد (إعادة تشغيل أو بروسيس تاني) بيلاقيه شغال."""
    import site_auth

    engine = support.ledger_engine()
    for name in (site_auth.SESSION_TABLE, site_auth.ATTEMPT_TABLE):
        with engine.begin() as conn:
            conn.execute(
                __import__("sqlalchemy").text(
                    f"create table if not exists {name} (session_id varchar(64), "
                    "principal varchar(64), created_at float, expires_at float, "
                    "revoked_at float, attempt_id varchar(64), attempted_at float, "
                    "outcome varchar(16))"
                )
            )
    first = site_auth.AuthStore(engine=engine)
    now = __import__("time").time()
    for i in range(site_auth.GLOBAL_MAX_FAILS):
        first.record_failure(now - 1 + i * 0.001)
    assert first.locked(now) is True
    # مخزن تاني على نفس القاعدة: القفل لسه شغال
    second = site_auth.AuthStore(engine=engine)
    assert second.locked(now) is True
    # وبعد نافذة القفل بيفتح
    assert second.locked(now + site_auth.LOCK_SECONDS + 1) is False


def test_db_down_fails_fast_and_closed(monkeypatch):
    monkeypatch.setenv("POSTGRES_URI", "postgresql://u:p@127.0.0.1:1/none")
    ledger._ENGINES.clear()
    t0 = time.time()
    with pytest.raises(ledger.LedgerUnavailable):
        ledger.LedgerStore()
    assert time.time() - t0 < 45
    ledger._ENGINES.clear()


def test_no_postgres_uri_is_unavailable_not_local_fallback(monkeypatch):
    monkeypatch.delenv("POSTGRES_URI", raising=False)
    with pytest.raises(ledger.LedgerUnavailable):
        ledger.LedgerStore()


def test_alert_send_failure_is_not_marked_and_retries(capsys):
    import ledger_maturity_alert as m

    store = ledger.LedgerStore(engine=support.ledger_engine())
    store.add(_bill(date(2026, 9, 2), 91))
    d = date(2026, 12, 1)
    assert m.run(d, store.list_all(), True, sender=lambda t: False, store=store) == -1
    assert store.list_all()[0]["alerted_on"] is None  # هيتعاد بكره
    assert m.run(d, store.list_all(), True, sender=lambda t: True, store=store) == 1


def test_alert_main_without_db_exits_nonzero_and_sends_nothing(monkeypatch, capsys):
    import ledger_maturity_alert as m

    monkeypatch.delenv("POSTGRES_URI", raising=False)
    assert m.main() == 1
    assert "nothing sent" in capsys.readouterr().out


def test_old_table_missing_columns_is_refused_with_a_clear_message():
    """جدول قديم ناقص أعمدة: التطبيق بيقف برسالة واضحة، ومابيضيفش الأعمدة بنفسه.

    الإضافة بقت ملك الترحيلات (2026-12-17): دور قاعدة بايثون الجديد ماعندوش ALTER،
    والإنشاء وقت التشغيل كان بيخفي الترحيل الناقص لحد ما استعلام يفشل في نص الليل.
    """
    from sqlalchemy import text

    eng = create_engine("sqlite://")
    with eng.begin() as c:
        c.execute(text("CREATE TABLE tbill_purchases (id INTEGER PRIMARY KEY)"))
    ledger._ENSURED.discard(eng)
    with pytest.raises(ledger.LedgerUnavailable) as err:
        ledger.LedgerStore(engine=eng)
    message = str(err.value)
    assert "مخطط القاعدة ناقص" in message
    assert "alerted_on" in message
    with eng.connect() as c:
        cols = [r[1] for r in c.execute(text("PRAGMA table_info(tbill_purchases)"))]
    assert "alerted_on" not in cols  # ولا عمود واحد بيتضاف من التطبيق


def test_alert_workflow_is_separate_light_and_scraper_untouched():
    wf = os.path.join(ROOT, ".github", "workflows")
    scrape = open(os.path.join(wf, "scheduled_scrape.yml"), encoding="utf-8").read()
    assert "ledger_maturity_alert" not in scrape  # الـ scraper مالوش علاقة بالتنبيه
    src = open(os.path.join(wf, "ledger_alerts.yml"), encoding="utf-8").read()
    assert "vars.LEDGER_ALERTS_ENABLED || '0'" in src
    # الأربعة معروفين ومقصودين. أي خامس جديد بيفشل الاختبار: السر الجديد مش
    # بيتضاف للـ workflow من غير ما حد يقصده ويكتبه هنا.
    assert set(re.findall(r"secrets\.([A-Z_]+)", src)) == {
        "POSTGRES_URI",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
        "LEDGER_ALERTS_DEADMAN_URL",
    }
    assert "permissions: {}" in src and "concurrency" in src
    assert "git-auto-commit" not in src and "git push" not in src  # من غير commits
    # 4 مرات يوميًا على توقيت القاهرة، مش UTC: الجدولة بقت بتاخد timezone،
    # فالساعات اتكتبت على الساعة اللي المستخدم شايفها (7،11،15،19).
    assert re.findall(r"- cron: '([^']+)'", src) == ["17 7,11,15,19 * * *"]
    assert "timezone: 'Africa/Cairo'" in src


# ---- جلسات وباسورد (AppTest) ----
def _auth_app():
    import streamlit as st

    # استيراد جوه الدالة مقصود: AppTest.from_function بينفّذ نص الدالة في موديول جديد
    import ledger_auth  # noqa: F811

    if ledger_auth.require_auth("t"):
        st.write("INSIDE")
        if st.button("out", key="out"):
            ledger_auth.logout()
            st.rerun()


def test_missing_password_locks_everything(monkeypatch):
    monkeypatch.delenv("LEDGER_PASSWORD", raising=False)
    at = AppTest.from_function(_auth_app).run()
    assert not at.exception
    assert not any("INSIDE" in m.value for m in at.markdown)
    assert at.error


def test_login_logout_cycles_and_independent_sessions(monkeypatch):
    monkeypatch.setenv("LEDGER_PASSWORD", "pw-test-only")
    a = AppTest.from_function(_auth_app).run()
    b = AppTest.from_function(_auth_app).run()
    for _ in range(5):
        a.text_input[0].set_value("pw-test-only")
        a.button[0].click().run()
        assert any("INSIDE" in m.value for m in a.markdown), "login failed"
        a.button(key="out").click().run()
        assert not any("INSIDE" in m.value for m in a.markdown)
    assert not any("INSIDE" in m.value for m in b.markdown)  # الجلسة التانية مقفولة
    assert not a.exception and not b.exception


def test_wrong_password_never_enters(monkeypatch):
    monkeypatch.setenv("LEDGER_PASSWORD", "pw-test-only")
    import site_auth

    site_auth.reset_store()
    at = AppTest.from_function(_auth_app).run()
    for _ in range(7):
        if not at.text_input:  # القفل اشتغل بعد المحاولات الغلط
            break
        at.text_input[0].set_value("nope")
        at.button[0].click().run()
        assert not any("INSIDE" in m.value for m in at.markdown)
    assert not at.text_input and (at.error or at.get("html"))  # مقفول ومفيش نموذج
    assert not at.exception
    site_auth.reset_store()


def test_countdown_text_formats():
    M = 60000
    assert (
        ledger.countdown_text(4 * 1440 * M + 10 * 60 * M + 12 * M)
        == "متبقٍ 4 يومًا 10 س 12 د"
    )
    assert ledger.countdown_text(90 * M) == "متبقٍ 1 س 30 د"
    assert ledger.countdown_text(5 * M) == "متبقٍ 5 د"
    assert ledger.countdown_text(-(2 * 1440 + 3 * 60) * M) == "تأخّر 2 يومًا 3 س"
    assert ledger.countdown_text(-(30) * M) == "تأخّر 0 س 30 د"


def test_maturity_epoch_respects_cairo_dst():
    # شتاءً UTC+2 وصيفًا UTC+3 (جدول التوقيت الصيفي المصري)
    from datetime import datetime, timezone

    w = ledger.maturity_epoch_ms(date(2027, 1, 15)) / 1000
    assert (
        datetime.fromtimestamp(w, timezone.utc).hour == 22
    )  # 00:00 القاهرة = 22:00 UTC (+2)
    s = ledger.maturity_epoch_ms(date(2027, 7, 15)) / 1000
    assert datetime.fromtimestamp(s, timezone.utc).hour == 21  # +3


def test_countdown_html_uses_given_now_not_cache():
    t = ledger.maturity_epoch_ms(date(2026, 12, 2))
    h1 = ledger.countdown_html(date(2026, 12, 2), t - 3 * 86400000)
    h2 = ledger.countdown_html(date(2026, 12, 2), t - 3 * 86400000 + 61 * 60000)
    assert "متبقٍ 3 يومًا 0 س 0 د" in h1 and "متبقٍ 2 يومًا 22 س 59 د" in h2
    assert f"data-t='{t}'" in h1


def test_countdown_js_is_single_timer_and_same_format_as_python():
    src = open(os.path.join(ROOT, "ui", "portfolio.py"), encoding="utf-8").read()
    assert src.count("setInterval") == 1 and "clearInterval" in src
    assert "__tbCountdown" in src and "querySelectorAll" in src
