"""البند 41: هل RLS بتحمي Streamlit فعلًا لما يتصل بدور مش مالك؟

`api/sql/032_python_role.sql` بيعمل دور `bills_py` بصلاحيات محدودة وسياسات على
`tbill_purchases` و`accounts`. الاختبار هنا بيطبق الملف على بوستجريس حقيقي
وبيتصل بالدور نفسه: من غير `app.account_id` مفيش صفوف، ومع الحساب بيظهر صف
الحساب بس، والكتابة على حساب تاني بترفض، ومفيش DELETE.

اللي مابيتغطاش هنا: إن الدور مفعّل على قاعدة الإنتاج نفسها - ده بيتأكد من
Neon، والخطوات في تقرير البند.
"""

from __future__ import annotations

import os
import pathlib

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import DBAPIError

import db_access

SQL_FILE = (
    pathlib.Path(__file__).resolve().parents[1] / "api" / "sql" / "032_python_role.sql"
)
URI = os.environ.get("POSTGRES_URI", "")
ACCOUNT_A = "aaaaaaaa-1111-1111-1111-111111111111"
ACCOUNT_B = "bbbbbbbb-2222-2222-2222-222222222222"

BILL_INSERT = (
    "insert into tbill_purchases (account_id, created_on, face_value, yield_rate,"
    " tenor_days, tax_rate, purchase_price, gross_return, tax_amount, issue_date,"
    " maturity_date, fees_confirmed)"
    " values (:id, '2026-01-01', 1000, 20, 180, 0, 1000, 200, 0, '2026-01-01',"
    " '2026-07-01', true)"
)

pytestmark = pytest.mark.skipif(
    not URI or not URI.startswith("postgresql"), reason="RLS محتاج بوستجريس"
)


@pytest.fixture(scope="module")
def owner():
    engine = create_engine(db_access.psycopg2_url(URI))
    with engine.begin() as conn:
        for account in (ACCOUNT_A, ACCOUNT_B):
            conn.execute(
                text(
                    "insert into accounts (id, is_admin, google_sub, email, name)"
                    " values (:id, false, :sub, :mail, :nm) on conflict (id) do nothing"
                ),
                {
                    "id": account,
                    "sub": f"sub-{account}",
                    "mail": f"{account[:8]}@test.local",
                    "nm": "حساب اختبار 41",
                },
            )
            conn.execute(
                text("delete from tbill_purchases where account_id = :id"),
                {"id": account},
            )
            conn.execute(
                text(BILL_INSERT),
                {"id": account},
            )
        conn.execute(text(SQL_FILE.read_text(encoding="utf-8")))
    return engine


def _as_role(conn, account: str | None):
    conn.execute(text("set local role bills_py"))
    if account:
        conn.execute(
            text("select set_config('app.account_id', :a, true)"), {"a": account}
        )
    else:
        conn.execute(text("select set_config('app.account_id', '', true)"))


def test_the_role_exists_and_cannot_login(owner):
    with owner.connect() as conn:
        row = conn.execute(
            text(
                "select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole"
                " from pg_roles where rolname = 'bills_py'"
            )
        ).fetchone()
    assert row is not None, "الدور bills_py مش موجود بعد تطبيق 032"
    assert row[0] is False and row[1] is False and row[2] is False and row[3] is False


def test_without_an_account_setting_the_role_sees_nothing(owner):
    with owner.begin() as conn:
        _as_role(conn, None)
        visible = conn.execute(text("select count(*) from tbill_purchases")).scalar()
    assert visible == 0, f"الدور شايف {visible} صف من غير app.account_id"


def test_the_role_sees_only_its_own_account(owner):
    with owner.begin() as conn:
        _as_role(conn, ACCOUNT_A)
        rows = conn.execute(
            text("select distinct account_id from tbill_purchases")
        ).fetchall()
        count = conn.execute(text("select count(*) from tbill_purchases")).scalar()
    assert count == 1
    assert [str(row[0]) for row in rows] == [ACCOUNT_A]


def test_writing_to_another_account_is_refused(owner):
    with pytest.raises(DBAPIError) as refused:
        with owner.begin() as conn:
            _as_role(conn, ACCOUNT_A)
            conn.execute(text(BILL_INSERT), {"id": ACCOUNT_B})
    assert "row-level security" in str(refused.value) or "42501" in str(refused.value)


def test_the_role_can_write_its_own_account(owner):
    with owner.begin() as conn:
        _as_role(conn, ACCOUNT_A)
        conn.execute(text(BILL_INSERT), {"id": ACCOUNT_A})
    with owner.connect() as conn:
        kept = conn.execute(
            text("select count(*) from tbill_purchases where account_id = :id"),
            {"id": ACCOUNT_A},
        ).scalar()
    assert kept == 2


def test_the_role_cannot_delete_or_create(owner):
    with pytest.raises(DBAPIError) as refused:
        with owner.begin() as conn:
            _as_role(conn, ACCOUNT_A)
            conn.execute(text("delete from tbill_purchases"))
    assert "permission denied" in str(refused.value).lower()
    with pytest.raises(DBAPIError) as ddl:
        with owner.begin() as conn:
            _as_role(conn, None)
            conn.execute(text("create table should_not_exist_41 (x int)"))
    assert "permission denied" in str(ddl.value).lower()


def test_the_accounts_row_is_visible_only_for_its_own_id(owner):
    with owner.begin() as conn:
        _as_role(conn, ACCOUNT_A)
        ids = [
            row[0] for row in conn.execute(text("select id from accounts")).fetchall()
        ]
    assert [str(i) for i in ids] == [ACCOUNT_A]
