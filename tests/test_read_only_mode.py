"""وضع الطوارئ للقراءة فقط: القراءة شغالة، والكتابة بتترفض برسالة مفهومة.

البند D-8 وB-40 وB-64 في ملف المشاكل النهائي (2026-12-17). نصف البند بتاع دور
القاعدة عند وكيل الـAPI (دور SELECT). النصف هنا: الموقع بيعرف إنه في وضع قراءة
فقط، ومابيحاولش يكتب، ولو القاعدة نفسها رفضت الكتابة الرسالة بتقول وضع القراءة
مش "قاعدة غير متاحة".

ومعاه البند B-40: مفيش DDL بيتنفذ وقت فتح الموقع، في وضع الطوارئ ولا في غيره.
"""

from __future__ import annotations

import inspect

import pytest

import db_access
import ledger
from tests import support


@pytest.fixture
def read_only(monkeypatch):
    monkeypatch.setenv(db_access.READ_ONLY_ENV, "1")
    return db_access.READ_ONLY_MESSAGE


def _bill(store):
    return store.add(
        dict(
            created_on=__import__("datetime").date(2026, 1, 1),
            yield_rate=26.0,
            tenor_days=91,
            tax_rate=20.0,
            face_value=100000.0,
            purchase_price=97000.0,
            gross_return=3000.0,
            tax_amount=600.0,
            issue_date=__import__("datetime").date(2026, 1, 1),
            maturity_date=__import__("datetime").date(2026, 4, 2),
        )
    )


def test_the_flag_is_off_by_default(monkeypatch):
    monkeypatch.delenv(db_access.READ_ONLY_ENV, raising=False)
    assert db_access.read_only_mode() is False
    assert db_access.write_blocked() == ""


@pytest.mark.parametrize("value", ["1", "true", "TRUE", "yes", "on"])
def test_the_flag_opens_with_any_true_like_value(monkeypatch, value):
    monkeypatch.setenv(db_access.READ_ONLY_ENV, value)
    assert db_access.read_only_mode() is True


@pytest.mark.parametrize("value", ["0", "false", "no", "off", ""])
def test_the_flag_stays_closed_for_false_like_values(monkeypatch, value):
    monkeypatch.setenv(db_access.READ_ONLY_ENV, value)
    assert db_access.read_only_mode() is False


def test_reads_still_work_and_every_write_is_refused(read_only):
    engine = support.ledger_engine()
    support.ensure_deleted_exports(engine)
    store = ledger.LedgerStore(engine=engine)
    assert store.list_all() == []  # القراءة شغالة
    with pytest.raises(ledger.LedgerReadOnly) as err:
        _bill(store)
    assert "وضع القراءة فقط" in str(err.value)
    assert str(err.value) == read_only


def test_an_existing_bill_cannot_be_updated_or_deleted_in_read_only(
    monkeypatch, read_only
):
    engine = support.ledger_engine()
    support.ensure_deleted_exports(engine)
    store = ledger.LedgerStore(engine=engine)
    monkeypatch.delenv(db_access.READ_ONLY_ENV, raising=False)
    bill_id = _bill(store)
    monkeypatch.setenv(db_access.READ_ONLY_ENV, "1")
    with pytest.raises(ledger.LedgerReadOnly):
        store.update_row(bill_id, {"note": "لا"})
    with pytest.raises(ledger.LedgerReadOnly):
        store.delete_row(bill_id)
    # الصف زي ما هو
    rows = store.list_all()
    assert len(rows) == 1 and rows[0]["note"] in (None, "")


def test_a_database_that_refuses_writes_reads_as_read_only_mode(monkeypatch):
    """دور قاعدة قراءة فقط بيرفض بـ read-only transaction: الرسالة تبقى وضع القراءة."""
    engine = support.ledger_engine()
    support.ensure_deleted_exports(engine)
    store = ledger.LedgerStore(engine=engine)
    monkeypatch.delenv(db_access.READ_ONLY_ENV, raising=False)

    def _refuse(*_args, **_kwargs):
        raise RuntimeError("cannot execute UPDATE in a read-only transaction")

    monkeypatch.setattr(store, "_scoped", lambda stmt: stmt)
    monkeypatch.setattr(engine, "begin", _refuse)
    with pytest.raises(ledger.LedgerReadOnly) as err:
        _bill(store)
    assert str(err.value) == db_access.READ_ONLY_MESSAGE


def test_a_real_write_error_is_not_reported_as_read_only(monkeypatch):
    engine = support.ledger_engine()
    store = ledger.LedgerStore(engine=engine)
    monkeypatch.delenv(db_access.READ_ONLY_ENV, raising=False)

    def _boom(*_args, **_kwargs):
        raise RuntimeError("connection reset by peer")

    monkeypatch.setattr(engine, "begin", _boom)
    with pytest.raises(RuntimeError) as err:
        _bill(store)
    assert not isinstance(err.value, ledger.LedgerReadOnly)


def test_the_site_never_opens_a_ddl_path():
    """B-40: لا create_all ولا ALTER TABLE في أي مسار تشغيل."""
    import postgres_manager
    import secret_admin_panel
    import update_data

    for module in (ledger, postgres_manager, secret_admin_panel, update_data):
        source = inspect.getsource(module)
        assert "create_all" not in source, module.__name__
        assert "CREATE TABLE" not in source, module.__name__
        assert "ADD COLUMN" not in source, module.__name__


def test_the_portfolio_warns_and_disables_writes_in_read_only():
    import ui.portfolio as portfolio

    source = inspect.getsource(portfolio)
    assert "db_access.read_only_mode()" in source
    assert "READ_ONLY_MESSAGE" in source
    assert "disabled=db_access.read_only_mode()" in source
