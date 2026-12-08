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
