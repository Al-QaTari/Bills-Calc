"""
التحديث السريع: قراءة أحدث البيانات المحفوظة من قاعدة البيانات بس.

قبل كده زر «⚡ تحديث سريع» في الصفحة الرئيسية كان بيشغّل نفس سكريبت التحديث الشامل
(update_data.py --force-refresh): يفتح متصفح، يجيب صفحة عطاءات البنك المركزي، يحفظ،
ويبعت تنبيهات تليجرام. يعني كان هو هو الشامل بالظبط، والاسم بس اللي مختلف.

دلوقتي بقى: التحديث السريع بيقرا آخر داتا محفوظة من القاعدة بسرعة، من غير متصفح
ولا موقع ولا تنبيهات ولا أي كتابة في القاعدة. الملف ده بيعمل القراءة بس (SELECT)
على نفس القاعدة اللي الصفحة بتقرا منها: PostgreSQL الأساسي، أو SQLite الاحتياطي
لو PostgreSQL مش متاح (نفس اختيار get_db_manager).

ليه مش بنستخدم load_latest_data أو get_latest_session_date؟ الاتنين بيلقطوا أي خطأ
ويرجعوا "مفيش بيانات"، فالزر هيقول "مفيش حاجة أحدث" وهو أصلًا مش قادر يقرا. هنا
الخطأ بيطلع لأعلى عشان الزر يبقى أحمر ويقول الحقيقة.
"""

from __future__ import annotations

import logging
from datetime import date, datetime
from typing import Any, Optional, Tuple

from sqlalchemy import text

import constants as C

logger = logging.getLogger(__name__)


def parse_session_date(value: Any) -> Optional[date]:
    """تاريخ الجلسة محفوظ في القاعدة كنص 'dd/mm/yyyy' -> date (أو None لو مش مفهوم)."""
    if value is None:
        return None
    try:
        return datetime.strptime(str(value).strip(), "%d/%m/%Y").date()
    except (TypeError, ValueError):
        return None


def latest_of(values) -> Tuple[Optional[str], Optional[date]]:
    """أحدث تاريخ جلسة من قيم نصية 'dd/mm/yyyy' (مقارنة بالتاريخ مش بالنص).

    المقارنة بالنص غلط: '05/01/2026' تطلع أكبر من '31/12/2025' وهي أقدم منها.
    """
    latest_value, latest_date = None, None
    for value in values:
        if isinstance(value, (tuple, list)):
            value = value[0] if value else None
        parsed = parse_session_date(value)
        if parsed is not None and (latest_date is None or parsed > latest_date):
            latest_value, latest_date = str(value).strip(), parsed
    return latest_value, latest_date


def read_latest_snapshot(store, shown_session: Optional[date] = None) -> dict:
    """
    يقرا أحدث عطاء محفوظ من القاعدة اللي الصفحة بتقرا منها (قراءة بس، مفيش كتابة).

    Args:
        store: نفس الـ adapter اللي الصفحة بتستخدمه (container.get(HistoricalDataStore)).
        shown_session: تاريخ الجلسة اللي على الشاشة دلوقتي، عشان نعرف إذا كان في
            حاجة أحدث في القاعدة لسه ما ظهرتش.

    Returns:
        {"latest_session": "dd/mm/yyyy" أو None,
         "latest_session_date": date أو None,
         "saved_at": وقت آخر حفظ (زي ما هو من القاعدة) أو None,
         "newer": bool}

    Raises:
        أي خطأ في القراءة بيطلع لأعلى (مش بيتبلع)، عشان الزر يبقى أحمر بدل ما
        يقول "مفيش حاجة أحدث" وهو أصلًا مش قادر يقرا.
    """
    engine = getattr(store, "engine", None)
    if engine is None:
        raise RuntimeError("مفيش اتصال بقاعدة البيانات")

    with engine.connect() as conn:
        rows = [
            row[0]
            for row in conn.execute(
                text(f'SELECT "{C.SESSION_DATE_COLUMN_NAME}" FROM "{C.TABLE_NAME}"')
            ).fetchall()
        ]
        saved_at = conn.execute(
            text(f'SELECT MAX("{C.DATE_COLUMN_NAME}") FROM "{C.TABLE_NAME}"')
        ).scalar()

    latest_value, latest_date = latest_of(rows)
    return {
        "latest_session": latest_value,
        "latest_session_date": latest_date,
        "saved_at": saved_at,
        "newer": bool(
            latest_date is not None
            and shown_session is not None
            and latest_date > shown_session
        ),
    }
