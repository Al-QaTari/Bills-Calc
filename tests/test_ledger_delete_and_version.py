"""حذف الإذن من الموقع: ناعم، برقم نسخة، وبنسخة استرداد.

البند A-32 وD-5 في ملف المشاكل النهائي (2026-12-17): الموقع كان بيعرض إذنًا اتمسح
من التطبيق، وبيحذف نهائيًا من غير رقم نسخة، فالحذف من الموقع كان بيسيب الـ Worker
والنسخة الاحتياطية شايفين صفًا حيًّا، وبيضيّع الاسترداد.

الاختبارات دي بتثبت:
1. الحذف من الموقع نقل للمهملات: الصف بيفضل، deleted_at بيتكتب، رقم النسخة بيزيد.
2. الصف المحذوف بيختفي من كل قراءات الدفتر.
3. نسخة الاسترداد بتتكتب في deleted_bill_exports، ولو الجدول مش موجود الحذف بيكمل.
4. رقم النسخة بيزيد مع كل تعديل، وبيتعرض في الواجهة.
5. مفيش DELETE بيتنفذ على الجدول من الموقع خالص.
"""

from __future__ import annotations

import inspect
from datetime import date

import pytest
from sqlalchemy import event, text

import ledger
from tests import support


def _bill(store, face=100000.0):
    return store.add(
        dict(
            created_on=date(2026, 1, 1),
            yield_rate=26.0,
            tenor_days=91,
            tax_rate=20.0,
            face_value=face,
            purchase_price=97000.0,
            gross_return=3000.0,
            tax_amount=600.0,
            issue_date=date(2026, 1, 1),
            maturity_date=date(2026, 4, 2),
        )
    )


def _store(*, exports=True):
    engine = support.ledger_engine()
    if exports:
        support.ensure_deleted_exports(engine)
    return ledger.LedgerStore(engine=engine), engine


def test_delete_moves_the_bill_to_the_trash_and_bumps_the_version():
    store, engine = _store()
    bill_id = _bill(store)
    store.delete_row(bill_id)

    with engine.connect() as conn:
        row = conn.execute(
            text("select deleted_at, version from tbill_purchases where id = :i"),
            {"i": bill_id},
        ).fetchone()
    assert row is not None, "الصف اتمسح نهائيًا من الموقع"
    assert row[0] is not None, "deleted_at ما اتكتبش"
    assert row[1] == 2, "رقم النسخة ما زادش مع الحذف"
    assert store.list_all() == []


def test_the_recovery_copy_is_written():
    store, engine = _store()
    bill_id = _bill(store, 250000.0)
    store.delete_row(bill_id)
    with engine.connect() as conn:
        rows = conn.execute(
            text("select bill_id, row_data from deleted_bill_exports")
        ).fetchall()
    assert len(rows) == 1
    assert rows[0][0] == bill_id
    assert "250000" in rows[0][1]


def test_a_missing_exports_table_does_not_block_the_delete():
    """النسخة مكمّلة للتصدير مش شرط للحذف: الصف في المهملات أصلًا ومش ضايع."""
    store, engine = _store(exports=False)
    bill_id = _bill(store)
    store.delete_row(bill_id)
    with engine.connect() as conn:
        deleted_at = conn.execute(
            text("select deleted_at from tbill_purchases where id = :i"),
            {"i": bill_id},
        ).scalar()
    assert deleted_at is not None
    assert store.list_all() == []


def test_no_delete_statement_is_ever_sent():
    store, engine = _store()
    bill_id = _bill(store)
    statements = []

    def _capture(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", _capture)
    try:
        store.delete_row(bill_id)
        # ٢٦: الصف المحذوف ناعم مش في الدفتر، فتعديله بقى يرفض بصوت عالي بدل ما
        # يعدي كأنه نجح. اللي بنقيسه هنا إن المسح نفسه مش بيبعت DELETE.
        with pytest.raises(ledger.RowNotFound):
            store.update_row(bill_id, {"note": "تعديل"})
    finally:
        event.remove(engine, "before_cursor_execute", _capture)
    assert not [s for s in statements if s.strip().upper().startswith("DELETE")]


def test_every_write_bumps_the_version():
    store, _ = _store()
    bill_id = _bill(store)
    assert store.list_all()[0]["version"] == 1
    store.update_row(bill_id, {"note": "أول تعديل"})
    assert store.list_all()[0]["version"] == 2
    store.update_row(bill_id, {"note": "تاني تعديل"})
    assert store.list_all()[0]["version"] == 3
    assert store.version_stamp() == 3


def test_a_save_from_a_stale_screen_is_refused():
    """٢٧: الصف اللي على الشاشة نسخته قديمة مايكتبش فوق تعديل أحدث."""
    store, _ = _store()
    bill_id = _bill(store)
    seen = store.list_all()[0]
    assert seen["version"] == 1

    # حد تاني عدّل الصف بعد ما الشاشة قرأته.
    store.update_row(bill_id, {"note": "تعديل حد تاني"})
    assert store.list_all()[0]["version"] == 2

    # الشاشة القديمة بتحفظ بنسخة ١: بيترفض، والقيمة الجديدة بتفضل.
    with pytest.raises(ledger.VersionConflict):
        store.update_row(
            bill_id, {"note": "من الشاشة القديمة", "version": seen["version"]}
        )
    assert store.list_all()[0]["note"] == "تعديل حد تاني"

    # والنسخة الصح بتعدي وبتزوّد الرقم.
    store.update_row(bill_id, {"note": "من الشاشة الجديدة", "version": 2})
    assert store.list_all()[0]["note"] == "من الشاشة الجديدة"
    assert store.list_all()[0]["version"] == 3


def test_confirm_field_update_carries_the_version_it_read():
    row = {"version": 7, "confirmed_fields": "", "actual_tax_debit": None}
    out = ledger.confirm_field_update(row, "tax", 600.0)
    assert out["version"] == 7


def test_deleting_a_bill_that_is_not_yours_is_loud():
    store, _ = _store()
    _bill(store)
    with pytest.raises(ledger.LedgerUnavailable):
        store.delete_row(9999)


def test_the_portfolio_shows_the_version_and_says_the_delete_is_soft():
    import ui.portfolio as portfolio

    source = inspect.getsource(portfolio)
    assert "رقم نسخة الدفتر" in source
    assert "نسخة الإذن" in source
    assert "المهملات" in source
    assert "٣٠ يومًا" in source
