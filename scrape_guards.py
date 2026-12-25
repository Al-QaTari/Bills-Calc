"""حماية الكتابة من سحب ناقص.

قبل كده save_data كان بيمسح كل صفوف الجلسة ويكتب اللي اتحلل بس: صفحة طلعت فيها
2 آجال من 4 كانت بتشيل الاتنين التانيين في صمت. الحماية هنا بترفض الكتابة لو
الآجال الجاية أقل من المخزنة لنفس الجلسة.
"""

import logging
from typing import Dict, Iterable, Set

logger = logging.getLogger(__name__)


class PartialScrapeError(RuntimeError):
    """السحب أقل من المخزون لنفس الجلسة: الكتابة اتلغت."""

    def __init__(self, session_date, missing: Iterable[int]):
        self.session_date = session_date
        self.missing = sorted(int(t) for t in missing)
        super().__init__(
            f"سحب ناقص لجلسة {session_date}: الآجال الناقصة "
            + ", ".join(str(t) for t in self.missing)
        )


def guard_partial_write(
    stored: Dict[str, Set[int]], incoming: Dict[str, Set[int]]
) -> None:
    """يرمي PartialScrapeError لو أي جلسة جاية ناقصة آجال موجودة أصلًا.

    آجال جديدة أو نفس المجموعة بتعدي زي ما هي. المقارنة على مستوى الجلسة نفسها.
    """
    for session_date, new_tenors in incoming.items():
        old_tenors = stored.get(str(session_date)) or set()
        if old_tenors and new_tenors < old_tenors:
            raise PartialScrapeError(session_date, old_tenors - new_tenors)


def alarm_partial_scrape(error: "PartialScrapeError") -> None:
    """تنبيه واحد في اليوم لنوع partial_scrape. مبيرميش استثناء أبدًا."""
    try:
        import update_data

        update_data._telegram_alarm("partial_scrape", str(error), severity="warning")
    except Exception as e:  # noqa: BLE001
        logger.warning("partial scrape alarm failed: %s", type(e).__name__)


# عمود تاريخ الإصدار الرسمي (backfill_history.py:627، وapi/sql/000_baseline_schema.sql:65-66).
ISSUE_DATE_COLUMN = "issue_date"


def table_has_issue_date(conn, table: str) -> bool:
    """هل العمود موجود على الجدول ده؟ القواعد القديمة بتضيفه بالـ backfill."""
    from sqlalchemy import inspect

    try:
        return ISSUE_DATE_COLUMN in {
            c["name"] for c in inspect(conn).get_columns(table)
        }
    except Exception as e:  # noqa: BLE001
        logger.warning("تعذر فحص عمود %s: %s", ISSUE_DATE_COLUMN, type(e).__name__)
        return False


def kept_issue_dates(conn, table: str, session_column: str, tenor_column: str) -> Dict:
    """تاريخ الإصدار المخزّن لكل (جلسة، أجل) قبل الحذف.

    تحديث العوائد بيمسح صفوف الجلسة ويكتبها من جديد بعائد جديد، وتاريخ الإصدار
    مش جاي من السحب (بيجي من الـ backfill). من غير الخريطة دي، أي جلسة
    اتحسبت مرتين تفقد تواريخ إصدارها لحد ما الـ backfill يتشغّل تاني.
    """
    from sqlalchemy import text

    if not table_has_issue_date(conn, table):
        return {}
    rows = conn.execute(
        text(
            f'SELECT "{session_column}", "{tenor_column}", "{ISSUE_DATE_COLUMN}" '
            f'FROM "{table}"'
        )
    )
    kept = {}
    for session_value, tenor_value, issue_value in rows:
        if issue_value is None:
            continue
        kept[(str(session_value), int(tenor_value))] = issue_value
    return kept


def restore_issue_dates(
    conn, table: str, session_column: str, tenor_column: str, kept: Dict
) -> int:
    """يرجّع تواريخ الإصدار المحفوظة على الصفوف اللي اتكتبت من جديد.

    بيتنفّذ في نفس المعاملة بعد الإدخال، فلو الكتابة اترجعت مافيش حاجة بتفضل.
    بيرجّع عدد الصفوف اللي اتحدّثت.
    """
    from sqlalchemy import text

    if not kept:
        return 0
    statement = text(
        f'UPDATE "{table}" SET "{ISSUE_DATE_COLUMN}" = :issue '
        f'WHERE "{session_column}" = :session_date AND "{tenor_column}" = :tenor'
    )
    restored = 0
    for (session_value, tenor_value), issue_value in kept.items():
        result = conn.execute(
            statement,
            {
                "issue": issue_value,
                "session_date": session_value,
                "tenor": tenor_value,
            },
        )
        restored += max(getattr(result, "rowcount", 0) or 0, 0)
    return restored
