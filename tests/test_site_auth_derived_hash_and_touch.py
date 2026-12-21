"""البندان 48 و49: الهاش المشتق مرة واحدة، وكتابة الجلسة اللي بتتأجل.

48 - `_configured_hash` كان بيشتق argon2id من `LEDGER_PASSWORD` في كل نداء، فكل
     تحقق بيدفع ~100ms وذاكرة، وكل نداء بيرجع هاش مختلف لنفس النص (ملح جديد).
49 - `touch` كان بيكتب صف الجلسة في القاعدة مع كل rerun في Streamlit، يعني كتابة
     Neon لكل تفاعل تقريبًا. التمديد بقى مرة كل TOUCH_WRITE_INTERVAL للجلسة.
"""

from __future__ import annotations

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
    monkeypatch.setenv(site_auth.PASSWORD_ENV, "pw-test-only-48")
    return "pw-test-only-48"


# --- 48 --------------------------------------------------------------------
def test_the_plaintext_password_is_hashed_once_not_once_per_check(
    monkeypatch, password
):
    calls = []
    real = site_auth.hash_password

    def counting(plain):
        calls.append(plain)
        return real(plain)

    monkeypatch.setattr(site_auth, "hash_password", counting)
    first = site_auth._configured_hash()
    second = site_auth._configured_hash()
    third = site_auth._configured_hash()
    assert len(calls) == 1, "الهاش المشتق اتحسب أكتر من مرة"
    # نفس الهاش في كل نداء: يعني المقارنة بتتم على قيمة ثابتة مش على ملح جديد كل مرة
    assert first == second == third
    assert first.startswith("$argon2id$")
    # والتحقق نفسه شغال بالهاش المشتق
    assert site_auth.verify_password(password) is True
    assert site_auth.verify_password(password + "x") is False
    assert len(calls) == 1


def test_a_configured_hash_never_triggers_derivation(monkeypatch):
    calls = []
    monkeypatch.delenv(site_auth.PASSWORD_ENV, raising=False)
    monkeypatch.setenv(site_auth.PASSWORD_HASH_ENV, site_auth.hash_password("سري-48"))
    monkeypatch.setattr(
        site_auth, "hash_password", lambda plain: calls.append(plain) or "x"
    )
    site_auth._configured_hash()
    site_auth._configured_hash()
    assert calls == []


# --- 49 --------------------------------------------------------------------
def _count_writes(store):
    calls = []
    real = store._write

    def counting(sql, params=None):
        calls.append(sql)
        return real(sql, params)

    store._write = counting
    return calls


def test_touch_does_not_write_on_every_rerun(engine, password):
    store = site_auth.store(engine)
    sid = site_auth.login(password, engine).session_id
    writes = _count_writes(store)
    for _ in range(20):  # 20 rerun متتاليين
        store.touch(sid)
    assert len(writes) <= 1, f"{len(writes)} كتابة لعشرين rerun"
    # والجلسة لسه حية ومهلتها ممتدة
    assert site_auth.principal(sid, engine) == site_auth.PRINCIPAL


def test_touch_still_extends_the_expiry_after_the_interval(engine, password):
    store = site_auth.store(engine)
    sid = site_auth.login(password, engine).session_id
    writes = _count_writes(store)
    store.touch(sid)
    assert len(writes) == 1
    with engine.connect() as conn:
        first = conn.execute(
            text("select expires_at from site_sessions where session_id = :s"),
            {"s": sid},
        ).scalar()
    # بعد ما الفاصل يعدي، التمديد بيوصل القاعدة تاني
    store._touched[sid] = time.time() - (site_auth.TOUCH_WRITE_INTERVAL + 1)
    time.sleep(0.01)
    store.touch(sid)
    assert len(writes) == 2
    with engine.connect() as conn:
        second = conn.execute(
            text("select expires_at from site_sessions where session_id = :s"),
            {"s": sid},
        ).scalar()
    assert second > first


def test_the_throttle_interval_is_bounded(engine, password):
    # مش "مفيش كتابة خالص": الفاصل لازم يكون أقصر من عمر الجلسة بكتير،
    # وإلا الجلسة تموت والسيرفر لسه فاكر إنها ممتدة.
    assert 0 < site_auth.TOUCH_WRITE_INTERVAL <= site_auth.SESSION_TTL_SECONDS / 4


def test_a_touch_never_resurrects_a_revoked_session(engine, password):
    store = site_auth.store(engine)
    sid = site_auth.login(password, engine).session_id
    site_auth.logout(sid, engine)
    store.touch(sid)
    assert site_auth.principal(sid, engine) is None
