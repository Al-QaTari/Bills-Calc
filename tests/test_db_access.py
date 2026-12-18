"""الوصول للقاعدة: الهوية على كل اتصال، وفحص المخطط بدل إنشائه.

البند D-1 وD-8 في ملف المشاكل النهائي (2026-12-17)، والزوج اللي لازم ينزل مع
باتش 18: دور قاعدة بايثون الجديد (`bills_py`) ماعندوش CREATE، وخاضع لـ RLS.
الاختبارات دي بتثبت:

1. التطبيق مابينشئش جدول ولا عمود وقت التشغيل، وبيقف برسالة واضحة لو المخطط ناقص.
2. الهوية (`app.account_id`) بتتحط على كل اتصال، والاتصال من غيرها بيشوف صفر صف.
3. الحساب الناقص خطأ ظاهر، مش نتيجة فاضية.
"""

from __future__ import annotations

import tempfile

import pytest
from sqlalchemy import create_engine, text

import db_access
import ledger
import postgres_manager
from tests import support


def _sqlite_without_schema():
    engine = create_engine("sqlite://")
    ledger._ENSURED.discard(engine)
    return engine


# ---------------------------------------------------------------------------
# 1. مفيش DDL وقت التشغيل
# ---------------------------------------------------------------------------
def test_a_missing_table_is_refused_and_never_created():
    engine = _sqlite_without_schema()
    with pytest.raises(ledger.LedgerUnavailable) as err:
        ledger.LedgerStore(engine=engine)
    assert "مخطط القاعدة ناقص" in str(err.value)
    assert "tbill_purchases" in str(err.value)
    # ولا جدول واحد اتنشأ
    assert db_access.schema_gaps(engine, "tbill_purchases") == ["tbill_purchases"]


def test_a_missing_column_is_named_in_the_message():
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE tbill_purchases (id INTEGER PRIMARY KEY)"))
    ledger._ENSURED.discard(engine)
    with pytest.raises(ledger.LedgerUnavailable) as err:
        ledger.LedgerStore(engine=engine)
    message = str(err.value)
    assert "account_id" in message and "alerted_on" in message
    with engine.connect() as conn:
        columns = {
            row[1] for row in conn.execute(text("PRAGMA table_info(tbill_purchases)"))
        }
    assert columns == {"id"}  # مفيش ALTER TABLE من التطبيق


def test_the_ledger_still_works_when_the_schema_is_there():
    engine = support.ledger_engine()
    store = ledger.LedgerStore(engine=engine)
    assert store.list_all() == []


# ---------------------------------------------------------------------------
# 2. الهوية على كل اتصال (بوستجريس حقيقي، محلي فقط)
# ---------------------------------------------------------------------------
@pytest.fixture(scope="module")
def pg_server():
    pgserver = pytest.importorskip("pgserver")
    srv = pgserver.get_server(tempfile.mkdtemp(prefix="pgdbaccess_"))
    yield srv
    srv.cleanup()


def test_every_connection_carries_the_account_id(pg_server):
    uri = pg_server.get_uri().replace("postgres://", "postgresql://", 1)
    engine = create_engine(uri)
    try:
        assert db_access.apply_account_context(
            engine, "11111111-1111-1111-1111-111111111111"
        )
        # اتصالين مختلفين من نفس الـ pool: الاتنين شايفين نفس الهوية
        with engine.connect() as conn:
            first = conn.execute(
                text("select current_setting('app.account_id', true)")
            ).scalar()
        with engine.connect() as conn:
            second = conn.execute(
                text("select current_setting('app.account_id', true)")
            ).scalar()
        assert first == second == "11111111-1111-1111-1111-111111111111"
    finally:
        engine.dispose()


def test_a_connection_without_the_context_sees_no_account(pg_server):
    """ده بالظبط اللي بيخلي الدفتر يبان فاضي: من غير الهوية السياسة بتحجب كل صف."""
    uri = pg_server.get_uri().replace("postgres://", "postgresql://", 1)
    engine = create_engine(uri)
    try:
        with engine.connect() as conn:
            value = conn.execute(
                text("select current_setting('app.account_id', true)")
            ).scalar()
            # نفس المقارنة اللي في سياسات api/sql: nullif(...,'')::uuid = null
            hidden = conn.execute(
                text("select nullif(current_setting('app.account_id', true), '')::uuid")
            ).scalar()
        assert value in (None, "")
        assert hidden is None
    finally:
        engine.dispose()


def test_a_missing_account_is_a_loud_failure_not_an_empty_ledger(
    pg_server, monkeypatch
):
    """مفيش BILLS_ACCOUNT_ID ومفيش حساب أدمن مقروء: بنقف، مابنرجعش دفتر فاضي."""
    monkeypatch.delenv(db_access.ACCOUNT_ENV, raising=False)
    uri = pg_server.get_uri().replace("postgres://", "postgresql://", 1)
    engine = create_engine(uri)
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "create table if not exists accounts (id varchar(36) primary key,"
                    " is_admin boolean, created_at timestamp default current_timestamp)"
                )
            )
            conn.execute(text("delete from accounts"))
            conn.execute(
                text(
                    "insert into accounts (id, is_admin) values ('22222222-2222-2222-2222-222222222222', false)"
                )
            )
        ledger._ACCOUNT_IDS.pop(engine, None)
        with pytest.raises(ledger.LedgerUnavailable) as err:
            ledger._resolve_account_id(engine)
        assert db_access.ACCOUNT_ENV in str(err.value)
    finally:
        engine.dispose()


def test_the_configured_account_wins_without_asking_the_database(
    pg_server, monkeypatch
):
    monkeypatch.setenv(db_access.ACCOUNT_ENV, "33333333-3333-3333-3333-333333333333")
    uri = pg_server.get_uri().replace("postgres://", "postgresql://", 1)
    engine = create_engine(uri)
    try:
        assert (
            ledger._resolve_account_id(engine) == "33333333-3333-3333-3333-333333333333"
        )
    finally:
        engine.dispose()


def test_postgres_manager_refuses_to_create_the_yields_table(pg_server, monkeypatch):
    """الدور الجديد ماعندوش CREATE: الفحص بيقف برسالة، والجدول مايتعملش."""
    monkeypatch.setenv("POSTGRES_URI", pg_server.get_uri())
    postgres_manager.dispose_shared_engines()
    uri = pg_server.get_uri().replace("postgres://", "postgresql://", 1)
    probe = create_engine(uri)
    try:
        with probe.begin() as conn:
            conn.execute(text("drop table if exists cbe_t_bills"))
        with pytest.raises(db_access.SchemaMissing) as err:
            postgres_manager.PostgresDBManager()
        assert "cbe_t_bills" in str(err.value)
        with probe.connect() as conn:
            assert (
                conn.execute(text("select to_regclass('cbe_t_bills')")).scalar() is None
            )
    finally:
        probe.dispose()
        postgres_manager.dispose_shared_engines()
