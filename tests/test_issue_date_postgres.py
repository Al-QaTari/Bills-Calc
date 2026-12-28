"""تاريخ الإصدار على Postgres: نفس الحماية اللي في نسخة SQLite.

السحب مابيجيبش issue_date (ده بيجي من backfill_history.py)، والعائد بيتحدّث
بمسح صفوف الجلسة وإدخالها من جديد. على SQLite فيه اختبار بيقيس ده، وعلى
Postgres - اللي هو القاعدة الحقيقية - ماكانش فيه. الاختبار ده بيكتب صف بتاريخ
إصدار، يعيد حفظ نفس الجلسة بعائد جديد، ويتأكد إن العائد اتحدّث وتاريخ الإصدار
فضل. والاختبار التاني بيقفل restore_issue_dates ويوري إن التاريخ بيضيع، فلو
الحماية اتشالت يوم من الأيام الاختبار الأول يفشل.
"""

import pandas as pd
import pytest
from sqlalchemy import create_engine, text

import constants as C
import db_access
from tests import support


def _frame(yield_value: float, session: str = "01/11/2026") -> pd.DataFrame:
    return pd.DataFrame(
        {
            C.TENOR_COLUMN_NAME: [91, 182, 273, 364],
            C.YIELD_COLUMN_NAME: [yield_value] * 4,
            C.SESSION_DATE_COLUMN_NAME: [session] * 4,
            C.DATE_COLUMN_NAME: [pd.Timestamp.utcnow()] * 4,
        }
    )


@pytest.fixture()
def pg(tmp_path, monkeypatch):
    pgserver = pytest.importorskip("pgserver")
    srv = pgserver.get_server(tmp_path / "pg", cleanup_mode="stop")
    uri = srv.get_uri()
    engine = create_engine(db_access.psycopg2_url(uri))
    with engine.connect() as conn:
        assert conn.execute(text("SELECT 1")).scalar() == 1, "pgserver is not up"
    support.ensure_cbe_table(engine)
    # العمود بيتضاف بالـ backfill، مش بالإنشاء: بنضيفه هنا عشان الاختبار يقيس
    # ضياع القيمة نفسها، مش وجود العمود.
    with engine.begin() as conn:
        conn.execute(
            text(
                f'ALTER TABLE "{C.TABLE_NAME}" ADD COLUMN IF NOT EXISTS "issue_date" TEXT'
            )
        )
    monkeypatch.setenv("POSTGRES_URI", uri)
    import postgres_manager as pm

    pm.dispose_shared_engines()
    yield engine, pm
    pm.dispose_shared_engines()
    srv.cleanup()


def _seed_issue_date(engine, value: str = "2026-01-01") -> None:
    with engine.begin() as conn:
        conn.execute(
            text(f'UPDATE "{C.TABLE_NAME}" SET "issue_date" = :d'),
            {"d": value},
        )


def _read(engine):
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.YIELD_COLUMN_NAME}", '
                f'"issue_date" FROM "{C.TABLE_NAME}" '
                f'WHERE "{C.SESSION_DATE_COLUMN_NAME}" = :s'
            ),
            {"s": "01/11/2026"},
        ).fetchall()
    return rows


def test_resaving_a_session_keeps_its_issue_date_on_postgres(pg):
    engine, pm = pg
    store = pm.PostgresDBManager()
    store.save_data(_frame(24.0))
    _seed_issue_date(engine)

    # نفس الجلسة بعائد جديد: الصفوف تتمسح وتتكتب من جديد.
    store.save_data(_frame(25.5))

    rows = _read(engine)
    assert len(rows) == 4
    assert {round(float(r[1]), 2) for r in rows} == {25.5}, "العائد اتحدّث"
    assert {r[2] for r in rows} == {"2026-01-01"}, "تاريخ الإصدار فضل زي ما هو"


def test_without_restore_issue_dates_the_date_is_lost(pg, monkeypatch):
    engine, pm = pg
    store = pm.PostgresDBManager()
    store.save_data(_frame(24.0))
    _seed_issue_date(engine)

    # الحماية مقفولة: لو ده عدّى، يبقى الاختبار الأول مش بيقيس حاجة.
    monkeypatch.setattr(pm, "restore_issue_dates", lambda *a, **k: None)
    store.save_data(_frame(25.5))

    rows = _read(engine)
    assert {round(float(r[1]), 2) for r in rows} == {25.5}
    assert {r[2] for r in rows} == {None}, "من غير الحماية التاريخ بيضيع"
