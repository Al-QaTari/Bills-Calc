"""البند القديم: الإذن المحذوف مابيظهرش في محفظة الموقع.

الحذف في النظام ناعم (`deleted_at`)، والـ Worker بيستبعد الصفوف دي. الموقع لازم
يشوف نفس الحقيقة، وإلا الإذن اللي اتمسح من التطبيق يفضل ظاهر في شريط «محفظتي»
ومعاه رقمه وتاريخه. `_scoped` هي المكان الوحيد اللي كل استعلام على الدفتر بيعدي
منه، والفلتر هناك.
"""

import os

import pytest
from sqlalchemy import create_engine, text

import db_access
import ledger

URI = os.environ.get("POSTGRES_URI", "")
pytestmark = pytest.mark.skipif(not URI.startswith("postgresql"), reason="postgres")


def test_a_deleted_bill_is_not_in_the_wallet_strip():
    engine = create_engine(db_access.psycopg2_url(URI))
    acct = "cccccccc-3333-3333-3333-333333333333"
    with engine.begin() as c:
        c.execute(
            text(
                "insert into accounts (id, google_sub, email, name, is_admin) values (:i,'s-cc','cc@test.local','حساب حذف',false) on conflict (id) do nothing"
            ),
            {"i": acct},
        )
        c.execute(
            text("delete from tbill_purchases where account_id = :i"), {"i": acct}
        )
        for live in (True, False):
            c.execute(
                text(
                    "insert into tbill_purchases (account_id, created_on, face_value, yield_rate, tenor_days,"
                    " tax_rate, purchase_price, gross_return, tax_amount, issue_date, maturity_date,"
                    " fees_confirmed, deleted_at) values (:i, '2026-01-01', 1000, 20, 180, 0, 1000, 200, 0,"
                    " '2026-01-01', '2026-07-01', true, :d)"
                ),
                {"i": acct, "d": None if live else "2026-02-02T00:00:00"},
            )
    store = (
        ledger.LedgerStore(engine=engine, account_id=acct)
        if "account_id" in ledger.LedgerStore.__init__.__code__.co_varnames
        else ledger.LedgerStore(engine=engine)
    )
    rows = store.list_strip_rows(include_amounts=True)
    assert len(rows) == 1, f"شريط المحفظة فيه {len(rows)} صف (المحذوف ظاهر)"
