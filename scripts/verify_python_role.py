#!/usr/bin/env python
"""فحص دور بايثون: هل RLS بتحمي اتصال الموقع فعلًا؟ (row 41)

    POSTGRES_URI='postgres://bills_py:...@...' python scripts/verify_python_role.py
    python scripts/verify_python_role.py --uri 'postgres://...' --account <uuid>

بيفحص، واحد واحد، وبيطبع PASS أو FAIL لكل بند ويرجع 1 لو فيه أي FAIL:

1. الدور اللي متصل مش superuser ومش عنده BYPASSRLS.
2. الدور مش مالك الجدول (أو الجدول FORCE RLS).
3. RLS مفعّلة على tbill_purchases و accounts.
4. من غير app.account_id الاستعلام بيرجع صفر صف (السياسة بتحجب).
5. مع app.account_id بيرجع صفوف الحساب ده بس.
6. مفيش CREATE ولا DELETE.

مفيش ولا باسورد ولا مفتاح بيطلع في أي رسالة.
"""

from __future__ import annotations

import argparse
import os
import sys
from typing import List, Tuple

from sqlalchemy import create_engine, text

# السكربت بيتشغّل من scripts/، وجذر المستودع مش على المسار افتراضيًا.
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db_access  # noqa: E402  (بعد تعديل المسار عن قصد)

PASS, FAIL = "PASS", "FAIL"


def check(
    results: List[Tuple[str, str, str]], name: str, ok: bool, detail: str = ""
) -> bool:
    results.append((PASS if ok else FAIL, name, detail))
    return ok


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify the Python database role protects the site with RLS."
    )
    parser.add_argument(
        "--uri", default=None, help="connection string (default: POSTGRES_URI)"
    )
    parser.add_argument(
        "--account",
        default=None,
        help="account id to prove isolation with (default: BILLS_ACCOUNT_ID)",
    )
    args = parser.parse_args()

    uri = (args.uri or os.environ.get("POSTGRES_URI") or "").strip()
    account = (args.account or os.environ.get("BILLS_ACCOUNT_ID") or "").strip()
    if not uri:
        print("FAIL no connection string: pass --uri or set POSTGRES_URI")
        return 1

    engine = create_engine(
        db_access.psycopg2_url(uri), connect_args={"connect_timeout": 10}
    )
    results: List[Tuple[str, str, str]] = []
    try:
        facts = db_access.rls_status(engine)
        check(
            results,
            "role is not superuser",
            not facts["superuser"],
            f"role={facts['role']}",
        )
        check(
            results,
            "role cannot bypass row-level security",
            not facts["bypassrls"],
            f"role={facts['role']}",
        )
        check(
            results,
            "role does not own the ledger table (or the table forces RLS)",
            not facts["table_owner"] or facts["rls_forced"],
            f"owner={facts['table_owner']} forced={facts['rls_forced']}",
        )
        check(
            results,
            "row-level security is enabled on tbill_purchases",
            facts["rls_enabled"],
        )
        with engine.connect() as conn:
            accounts_rls = conn.execute(
                text(
                    "select coalesce((select relrowsecurity from pg_class where oid = to_regclass('accounts')), false)"
                )
            ).scalar()
        check(results, "row-level security is enabled on accounts", bool(accounts_rls))

        # Isolation: with no account set the policy matches nothing, and with an
        # account set it matches that account's rows only.
        with engine.connect() as conn:
            conn.execute(text("select set_config('app.account_id', '', false)"))
            conn.commit()
            without = conn.execute(
                text("select count(*) from tbill_purchases")
            ).scalar()
        check(
            results,
            "no account set means zero rows",
            int(without or 0) == 0,
            f"rows={without}",
        )

        if account:
            with engine.connect() as conn:
                conn.execute(
                    text("select set_config('app.account_id', :a, false)"),
                    {"a": account},
                )
                conn.commit()
                rows = conn.execute(
                    text("select count(*) from tbill_purchases")
                ).scalar()
                others = conn.execute(
                    text(
                        "select count(*) from tbill_purchases where account_id <> cast(:a as uuid)"
                    ),
                    {"a": account},
                ).scalar()
            check(
                results,
                "an account sees its own rows only",
                int(others or 0) == 0,
                f"rows={rows} foreign={others}",
            )
        else:
            results.append(
                (
                    FAIL,
                    "an account sees its own rows only",
                    "pass --account to prove it",
                )
            )

        # No DDL, no DELETE - asked of the catalogue, never by attempting the write.
        #
        # These two checks used to run the statement and call any error a pass.
        # Run as the owner, `create table py_should_not (id int)` SUCCEEDED and the
        # connection committed it: the script left a table behind on the database
        # it was auditing, and every later run failed with "already exists" - a
        # refusal that had nothing to do with privileges, reported as PASS. A
        # privilege question has a read-only answer, so it is asked as one: these
        # two queries cannot create, delete or change anything.
        with engine.connect() as conn:
            can_create = conn.execute(
                text("select has_schema_privilege(current_user, 'public', 'CREATE')")
            ).scalar()
            can_delete = conn.execute(
                text(
                    "select has_table_privilege(current_user, 'tbill_purchases', 'DELETE')"
                )
            ).scalar()
        check(
            results,
            "cannot create a table",
            not bool(can_create),
            f"create on schema public={bool(can_create)}",
        )
        check(
            results,
            "cannot delete a bill",
            not bool(can_delete),
            f"delete on tbill_purchases={bool(can_delete)}",
        )
    finally:
        engine.dispose()

    for status, name, detail in results:
        print(f"{status} {name}" + (f" ({detail})" if detail else ""))
    failures = sum(1 for status, _, _ in results if status == FAIL)
    print(f"\n{len(results) - failures} passed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
