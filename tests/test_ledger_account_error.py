"""رسالة صاحب الدفتر الناقص: خطأ مفهوم بدل خطأ القاعدة.

البند: الإذن اللي مالوش حساب كان بيفشل بـ NOT NULL من القاعدة (رسالة إنجليزي عن
عمود، مش عن إعداد ناقص). الاختبارات دي بتثبت إن الرفض بقى من التطبيق، برسالة
بتقول العلاج، وإن القاعدة نفسها متلمستش.
"""

from __future__ import annotations

from datetime import date

import pytest
from sqlalchemy import text

import db_access
import ledger
from tests import support


def _bill(store):
    return store.add(
        dict(
            created_on=date(2026, 1, 1),
            yield_rate=26.0,
            tenor_days=91,
            tax_rate=20.0,
            face_value=100000.0,
            purchase_price=97000.0,
            gross_return=3000.0,
            tax_amount=600.0,
            issue_date=date(2026, 1, 1),
            maturity_date=date(2026, 4, 2),
        )
    )


def _engine_with_accounts(account_id, *, admin=False):
    engine = support.ledger_engine(accounts=False)
    with engine.begin() as conn:
        conn.execute(
            text(
                "create table accounts (id varchar(36) primary key, is_admin boolean,"
                " created_at timestamp default current_timestamp)"
            )
        )
        conn.execute(
            text("insert into accounts (id, is_admin) values (:id, :admin)"),
            {"id": account_id, "admin": admin},
        )
    return engine


def test_a_bill_with_no_account_is_refused_with_a_clear_message():
    store = ledger.LedgerStore(engine=support.ledger_engine(accounts=False))
    with pytest.raises(ledger.LedgerUnavailable) as err:
        _bill(store)
    message = str(err.value)
    assert "BILLS_ACCOUNT_ID" in message  # بتقول العلاج
    assert "NOT NULL" not in message and "null value" not in message
    assert store.list_all() == []  # مفيش صف نصفي


def test_a_configured_account_is_used_without_asking_the_database(monkeypatch):
    account = "44444444-4444-4444-4444-444444444444"
    engine = _engine_with_accounts(account)
    monkeypatch.setenv(db_access.ACCOUNT_ENV, account)
    store = ledger.LedgerStore(engine=engine)
    assert store.account_id == account
    row_id = _bill(store)
    with engine.connect() as conn:
        assert (
            conn.execute(
                text("select account_id from tbill_purchases where id = :i"),
                {"i": row_id},
            ).scalar()
            == account
        )


def test_the_admin_account_is_the_fallback_when_nothing_is_configured(monkeypatch):
    account = "55555555-5555-5555-5555-555555555555"
    monkeypatch.delenv(db_access.ACCOUNT_ENV, raising=False)
    engine = _engine_with_accounts(account, admin=True)
    store = ledger.LedgerStore(engine=engine)
    assert store.account_id == account
    assert _bill(store) > 0
