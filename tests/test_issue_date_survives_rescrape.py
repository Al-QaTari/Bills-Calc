"""تاريخ الإصدار لازم يفضل موجود لما نفس الجلسة تتحسب تاني.

العائد بيتحدّث بمسح صفوف الجلسة وإدخالها من جديد، والسحب مابيجيبش
issue_date (ده بيجي من backfill_history.py). فكل تحديث للعوائد كان بيمسح
تواريخ الإصدار من الصفوف، والموقع يفضل يقول "الإصدار غير معروف" لحد ما
الـ backfill يتشغّل تاني.

الاختبارات دي بتكتب صف بتاريخ إصدار، وبعدين تعيد حفظ نفس الجلسة بعائد
جديد، وتتأكد إن العائد اتحدّث وتاريخ الإصدار فضل زي ما هو.
"""

import pandas as pd
from sqlalchemy import text

import constants as C
from db_manager import SQLiteDBManager


def _rows(items):
    return pd.DataFrame(
        [
            {
                C.TENOR_COLUMN_NAME: t,
                C.YIELD_COLUMN_NAME: y,
                C.SESSION_DATE_COLUMN_NAME: s,
                C.DATE_COLUMN_NAME: pd.to_datetime(when),
            }
            for t, y, s, when in items
        ]
    )


def _issue_dates(db):
    with db.engine.connect() as conn:
        rows = conn.execute(
            text(
                f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}", '
                f'"issue_date" FROM "{C.TABLE_NAME}"'
            )
        )
        return {(int(t), str(s)): i for t, s, i in rows}


def _add_issue_column(db):
    """العمود بيتضاف بالـ backfill، مش بالإنشاء: بنضيفه هنا عشان الاختبار
    يقيس ضياع القيمة نفسها، مش وجود العمود."""
    with db.engine.begin() as conn:
        columns = {
            row[1] for row in conn.execute(text(f'PRAGMA table_info("{C.TABLE_NAME}")'))
        }
        if "issue_date" not in columns:
            conn.execute(
                text(f'ALTER TABLE "{C.TABLE_NAME}" ADD COLUMN "issue_date" TEXT')
            )


def test_resaving_a_session_keeps_its_issue_date(tmp_path):
    db = SQLiteDBManager(db_filename=tmp_path / "issue.db")
    _add_issue_column(db)
    db.save_data(_rows([(91, 24.0, "01/11/2026", "2026-01-01")]))
    with db.engine.begin() as conn:
        conn.execute(
            text(
                f'UPDATE "{C.TABLE_NAME}" SET "issue_date" = :issue '
                f'WHERE "{C.TENOR_COLUMN_NAME}" = 91'
            ),
            {"issue": "2025-12-30"},
        )

    # نفس الجلسة بعائد جديد، زي تحديث العوائد بالظبط
    db.save_data(_rows([(91, 24.7, "01/11/2026", "2026-01-08")]))

    stored = _issue_dates(db)
    assert (
        stored[(91, "01/11/2026")] == "2025-12-30"
    ), "تاريخ الإصدار ضاع مع إعادة الحفظ"
    with db.engine.connect() as conn:
        new_yield = conn.execute(
            text(
                f'SELECT "{C.YIELD_COLUMN_NAME}" FROM "{C.TABLE_NAME}" '
                f'WHERE "{C.TENOR_COLUMN_NAME}" = 91'
            )
        ).scalar()
    assert float(new_yield) == 24.7, "العائد نفسه لازم يتحدّث"


def test_a_new_session_has_no_issue_date_invented_for_it(tmp_path):
    db = SQLiteDBManager(db_filename=tmp_path / "new.db")
    _add_issue_column(db)
    db.save_data(_rows([(91, 24.0, "01/11/2026", "2026-01-01")]))
    db.save_data(_rows([(182, 23.0, "08/11/2026", "2026-01-08")]))

    stored = _issue_dates(db)
    assert stored[(182, "08/11/2026")] is None
    assert stored[(91, "01/11/2026")] is None


def test_kept_dates_survive_a_table_without_the_column(tmp_path):
    """قاعدة قديمة لسه ماعندهاش العمود: الحفظ يشتغل عادي، مافيش اختراع تواريخ."""
    db = SQLiteDBManager(db_filename=tmp_path / "old.db")
    with db.engine.begin() as conn:
        conn.execute(text(f'DROP TABLE "{C.TABLE_NAME}"'))
        conn.execute(
            text(
                f'CREATE TABLE "{C.TABLE_NAME}" ('
                f'"{C.TENOR_COLUMN_NAME}" INTEGER NOT NULL, '
                f'"{C.YIELD_COLUMN_NAME}" REAL NOT NULL, '
                f'"{C.SESSION_DATE_COLUMN_NAME}" TEXT NOT NULL, '
                f'"{C.DATE_COLUMN_NAME}" DATETIME NOT NULL, '
                f'PRIMARY KEY ("{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}"))'
            )
        )

    db.save_data(_rows([(91, 24.0, "01/11/2026", "2026-01-01")]))
    db.save_data(_rows([(91, 24.9, "01/11/2026", "2026-01-08")]))

    from scrape_guards import kept_issue_dates

    with db.engine.connect() as conn:
        assert (
            kept_issue_dates(
                conn, C.TABLE_NAME, C.SESSION_DATE_COLUMN_NAME, C.TENOR_COLUMN_NAME
            )
            == {}
        )
        value = conn.execute(
            text(f'SELECT "{C.YIELD_COLUMN_NAME}" FROM "{C.TABLE_NAME}"')
        ).scalar()
    assert float(value) == 24.9
