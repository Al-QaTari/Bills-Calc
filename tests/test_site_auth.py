"""مصادقة الموقع: الهاش، والجلسة القابلة للإلغاء، والقفل الصامد، والهوية المخزّنة.

البند D-4 (وB-41) في ملف المشاكل النهائي 2026-12-17. العيوب الأربعة اللي كانوا في
`ledger_auth.py` قبل كده، وكل اختبار هنا بيفشل على الشجرة القديمة:

1. الكلمة كانت بتتقارن نصًا (`compare_digest` على النص المضبوط).
2. الجلسة كانت مهلة في `session_state` بس، مفيش طريقة تلغيها.
3. القفل كان عدّاد في ذاكرة العملية، بيتصفّر مع إعادة التشغيل أو بروسيس تاني.
4. الهوية (مين داخل) كانت في ذاكرة العملية، مش في صف.
"""

from __future__ import annotations

import inspect
import time

import pytest
from sqlalchemy import text

import ledger_auth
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
    monkeypatch.setenv(site_auth.PASSWORD_ENV, "pw-test-only")
    return "pw-test-only"


# ---------------------------------------------------------------------------
# 1. الهاش بدل النص
# ---------------------------------------------------------------------------
def test_the_password_is_never_compared_as_plaintext(password):
    stored = site_auth._configured_hash()
    assert stored.startswith("$argon2id$")
    assert password not in stored
    assert site_auth.verify_password(password) is True
    assert site_auth.verify_password(password + "x") is False
    # المقارنة نفسها: دالة التحقق مافيهاش مقارنة نص، والوحدة مابتستوردش hmac أصلًا
    assert "compare_digest" not in inspect.getsource(site_auth.verify_password)
    assert "import hmac" not in inspect.getsource(site_auth)


def test_a_stored_hash_is_used_directly(monkeypatch):
    monkeypatch.delenv(site_auth.PASSWORD_ENV, raising=False)
    monkeypatch.setenv(site_auth.PASSWORD_HASH_ENV, site_auth.hash_password("سري-123"))
    assert site_auth.verify_password("سري-123") is True
    assert site_auth.verify_password("سري-124") is False


def test_an_empty_candidate_never_matches(password):
    assert site_auth.verify_password("") is False
    assert site_auth.verify_password("   ") is False


# ---------------------------------------------------------------------------
# 2. الجلسة صف، والإلغاء بيسري
# ---------------------------------------------------------------------------
def test_a_session_is_a_row_and_can_be_revoked(engine, password):
    result = site_auth.login(password, engine)
    assert result.ok and result.session_id
    with engine.connect() as conn:
        row = conn.execute(
            text("select principal from site_sessions where session_id = :s"),
            {"s": result.session_id},
        ).fetchone()
    assert row is not None and row[0] == site_auth.PRINCIPAL  # الهوية في الصف
    assert site_auth.principal(result.session_id, engine) == site_auth.PRINCIPAL

    site_auth.logout(result.session_id, engine)
    # العميل لسه ماسك المُعرّف، والجلسة ميتة على السيرفر
    assert site_auth.principal(result.session_id, engine) is None


def test_logout_everywhere_kills_all_sessions(engine, password):
    first = site_auth.login(password, engine)
    second = site_auth.login(password, engine)
    assert first.session_id != second.session_id
    site_auth.logout_everywhere(engine)
    assert site_auth.principal(first.session_id, engine) is None
    assert site_auth.principal(second.session_id, engine) is None


def test_an_expired_session_is_dead(engine, password):
    result = site_auth.login(password, engine)
    with engine.begin() as conn:
        conn.execute(
            text("update site_sessions set expires_at = :e where session_id = :s"),
            {"e": time.time() - 1, "s": result.session_id},
        )
    assert site_auth.principal(result.session_id, engine) is None


# ---------------------------------------------------------------------------
# 3. القفل بيعدّي إعادة التشغيل وبروسيس تاني
# ---------------------------------------------------------------------------
def test_the_lockout_survives_a_restart_and_a_second_process(engine, password):
    for _ in range(site_auth.MAX_ATTEMPTS):
        site_auth.login("غلط", engine)
    # إعادة تشغيل: مخزن جديد على نفس القاعدة
    site_auth.reset_store()
    blocked = site_auth.login(password, engine)
    assert blocked.ok is False
    assert "انتظر" in blocked.message
    # وبروسيس تاني: مخزن مستقل تمامًا
    other = site_auth.AuthStore(engine=engine)
    assert other.locked() is True


def test_a_good_password_clears_the_failures(engine, password):
    for _ in range(site_auth.MAX_ATTEMPTS - 1):
        site_auth.login("غلط", engine)
    assert site_auth.login(password, engine).ok is True
    site_auth.reset_store()
    assert site_auth.AuthStore(engine=engine).locked() is False


def test_an_empty_password_is_not_counted_as_a_failure(engine, password):
    site_auth.login("   ", engine)
    assert site_auth.AuthStore(engine=engine).failures_since(0) == 0


# ---------------------------------------------------------------------------
# 4. وضع القراءة فقط: الدخول شغال، ومفيش كتابة
# ---------------------------------------------------------------------------
def test_read_only_mode_logs_in_without_writing(monkeypatch, password):
    monkeypatch.setenv("BILLS_READ_ONLY", "1")
    site_auth.reset_store()
    result = site_auth.login(password, None)
    assert result.ok and result.session_id
    assert site_auth.principal(result.session_id, None) == site_auth.PRINCIPAL
    assert site_auth.store(None).memory_only is True


def test_the_gate_refuses_when_no_password_is_configured(monkeypatch):
    monkeypatch.delenv(site_auth.PASSWORD_ENV, raising=False)
    monkeypatch.delenv(site_auth.PASSWORD_HASH_ENV, raising=False)
    site_auth.reset_store()
    assert ledger_auth.is_configured() is False
    assert ledger_auth.is_authenticated() is False


def test_a_missing_grant_is_loud_and_never_a_silent_memory_session(monkeypatch):
    """منح ناقص في تركيب بارد: رسالة واضحة، مش جلسة في الذاكرة تبدو ناجحة."""
    monkeypatch.setenv(site_auth.PASSWORD_ENV, "pw-test-only")
    monkeypatch.delenv(site_auth.PASSWORD_HASH_ENV, raising=False)
    monkeypatch.delenv("BILLS_READ_ONLY", raising=False)
    site_auth.reset_store()

    class _RefusingEngine:
        dialect = None

        def connect(self):
            raise PermissionError("permission denied for table site_sessions")

        def begin(self):
            raise PermissionError("permission denied for table site_sessions")

    result = site_auth.login("pw-test-only", _RefusingEngine())
    assert result.ok is False
    # البند 46: رسالة مصححة للزائر، والتفصيل التقني مش فيها
    assert "مسؤول النظام" in result.message
    assert "site_sessions" not in result.message
    assert "PermissionError" not in result.message
    assert site_auth.store(None).memory_only is False


def test_read_only_mode_is_the_only_place_memory_is_used(monkeypatch):
    monkeypatch.setenv(site_auth.PASSWORD_ENV, "pw-test-only")
    monkeypatch.setenv("BILLS_READ_ONLY", "1")
    site_auth.reset_store()

    class _RefusingEngine:
        dialect = None

        def connect(self):
            raise PermissionError("read-only")

        def begin(self):
            raise PermissionError("read-only")

    result = site_auth.login("pw-test-only", _RefusingEngine())
    assert result.ok is True
    assert site_auth.store(None).memory_only is True
