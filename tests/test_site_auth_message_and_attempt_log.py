"""البندان 46 و47 في مصادقة الموقع.

46 - رسالة الدخول كانت بتحمل نوع الاستثناء وأسماء الجداول (`AuthUnavailable` كان
     بيبني نصه من `type(error).__name__` و`site_sessions`/`site_login_attempts`)،
     وده بيوصل لشاشة دخول عامة. الرسالة بقت مصححة، والتفصيل في اللوج.
47 - نجاح الدخول كان بيعمل `delete from site_login_attempts`: سجل كل المحاولات
     الفاشلة يختفي بمجرد دخول ناجح. دلوقتي بيتكتب صف 'ok' والعدّاد بيعدّ اللي بعده.
"""

from __future__ import annotations

import logging
import time

import pytest
from sqlalchemy import text

import site_auth
from tests import support


@pytest.fixture
def engine():
    eng = support.ledger_engine()
    with eng.begin() as conn:
        conn.execute(
            text(
                "create table site_sessions (session_id varchar(64) primary key,"
                " principal varchar(64) not null, created_at float not null,"
                " expires_at float not null, revoked_at float)"
            )
        )
        conn.execute(
            text(
                "create table site_login_attempts (attempt_id varchar(64) primary key,"
                " attempted_at float not null, outcome varchar(16) not null)"
            )
        )
    site_auth.reset_store()
    return eng


@pytest.fixture
def password(monkeypatch):
    monkeypatch.delenv(site_auth.PASSWORD_HASH_ENV, raising=False)
    monkeypatch.setenv(site_auth.PASSWORD_ENV, "pw-test-only-46")
    monkeypatch.delenv("BILLS_READ_ONLY", raising=False)
    return "pw-test-only-46"


# --- 46 --------------------------------------------------------------------
def test_the_login_message_never_names_the_exception_or_a_table(password, caplog):
    class _RefusingEngine:
        dialect = None

        def connect(self):
            raise RuntimeError('relation "site_sessions" does not exist')

        def begin(self):
            raise RuntimeError('relation "site_sessions" does not exist')

    with caplog.at_level(logging.ERROR):
        result = site_auth.login(password, _RefusingEngine())
    assert result.ok is False and result.session_id is None
    message = result.message
    for leak in (
        "RuntimeError",
        "site_sessions",
        "site_login_attempts",
        "relation",
        "does not exist",
        "psycopg",
        "sqlalchemy",
    ):
        assert leak.lower() not in message.lower(), f"الرسالة بتكشف {leak}: {message}"
    # الرسالة مصححة ومفهومة، مش فاضية ولا رمز خطأ
    assert len(message) > 20
    assert any("\u0600" <= ch <= "\u06ff" for ch in message)  # عربي
    # والتفصيل التقني اتحفظ في اللوج
    assert "site_sessions" in caplog.text
    assert "RuntimeError" in caplog.text


def test_the_unavailable_error_carries_its_detail_separately(password):
    error = site_auth.AuthUnavailable("رسالة للزائر", detail="ProgrammingError: boom")
    assert str(error) == "رسالة للزائر"
    assert error.detail == "ProgrammingError: boom"


# --- 47 --------------------------------------------------------------------
def _rows(engine):
    with engine.connect() as conn:
        return conn.execute(
            text("select outcome from site_login_attempts order by attempted_at")
        ).fetchall()


def test_a_successful_login_keeps_the_whole_attempt_log(engine, password):
    site_auth.login("غلط-1", engine)
    site_auth.login("غلط-2", engine)
    ok = site_auth.login(password, engine)
    assert ok.ok is True
    outcomes = [row[0] for row in _rows(engine)]
    assert outcomes.count("fail") == 2, "سجل المحاولات الفاشلة اتمسح"
    assert "ok" in outcomes, "مفيش أثر للدخول الناجح في السجل"
    assert len(outcomes) == 3


def test_the_counter_resets_on_success_but_the_log_stays(engine, password):
    for _ in range(3):
        site_auth.login("غلط", engine)
    assert site_auth.store(engine).failures_since(0) == 3
    site_auth.login(password, engine)
    assert site_auth.store(engine).failures_since(0) == 0
    # السجل نفسه لسه فيه التلاتة
    assert [row[0] for row in _rows(engine)].count("fail") == 3


def test_failures_after_the_success_count_again(engine, password):
    site_auth.login("غلط", engine)
    site_auth.login(password, engine)
    site_auth.login("غلط-تاني", engine)
    assert site_auth.store(engine).failures_since(0) == 1


def test_the_lockout_still_bites_after_a_success(engine, password):
    store = site_auth.store(engine)
    t = time.time()
    for _ in range(site_auth.MAX_ATTEMPTS):
        store.record_failure(t)
    assert store.locked(t + 1) is True
    store.clear_failures()
    after = time.time()
    assert store.locked(after + 1) is False
    for _ in range(site_auth.MAX_ATTEMPTS):
        store.record_failure(after + 1)
    assert store.locked(after + 2) is True


def test_a_failing_store_is_the_closed_door_not_a_traceback(password, monkeypatch):
    """البند 46، المسار الأخير: بناء المخزن كان بره الـtry.

    `store(engine)` بيتصل بالقاعدة أول ما بيتنادى. لو الاتصال فشل، الاستثناء كان
    بيطلع لستريملت، وستريملت بيعرض نصه للزائر — وده بالظبط اللي البند عايز يمنعه.
    """

    def boom(_engine=None):
        raise RuntimeError(
            "psycopg2.OperationalError: relation site_sessions does not exist"
        )

    monkeypatch.setattr(site_auth, "store", boom)
    result = site_auth.login("أي-كلمة")
    assert result.ok is False
    assert result.session_id is None
    assert "site_sessions" not in result.message
    assert "psycopg2" not in result.message
    assert "RuntimeError" not in result.message
    assert "دفتر المحفظة مغلق" in result.message


def test_the_unavailable_error_keeps_its_own_sentence(password, monkeypatch):
    """AuthUnavailable نصه مصحح أصلًا، فبيوصل زي ما هو مش بالرسالة العامة."""

    def boom(_engine=None):
        raise site_auth.AuthUnavailable("دفتر المحفظة مغلق: تعذّر حفظ الجلسة.")

    monkeypatch.setattr(site_auth, "store", boom)
    result = site_auth.login("أي-كلمة")
    assert result.ok is False
    assert result.message == "دفتر المحفظة مغلق: تعذّر حفظ الجلسة."
