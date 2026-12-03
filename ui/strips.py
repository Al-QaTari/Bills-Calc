"""
شريطان متحركان في أول الصفحة (CSS بس، من غير JavaScript):
- شريط الحالة العام: تليجرام، العطاء القادم، حالة القاعدة، وتحذير البيانات القديمة (لما يكون صحيح بس).
- شريط "محفظتي": أقرب 5 أذون مفتوحة. القيمة بتظهر •••••• لحد ما الدفتر يتفتح بالباسورد.

الدوال هنا نقية (من غير Streamlit ولا قاعدة بيانات) عشان تتختبر لوحدها.
مهم للخصوصية: دالة portfolio_items مبتستخدمش أي مبلغ إلا لو unlocked=True.
"""

from __future__ import annotations

import math
from datetime import date, datetime, timezone
from html import escape
from typing import Any, Dict, Iterable, List, Optional, Tuple

import ledger
import constants as C

Item = Tuple[str, str]  # (css class: "" | "b" | "a" | "g" | "r", text)

MASK = "••••••"
# الشريط بيتكرر كذا نسخة عشان يغطي عرض الشاشة في كل لحظة (شرحه في strip_html).
COPIES_MAX = 6
# كلاس الشريط حسب عدد النسخ (المفاتيح موجودة في css/polish.css كـ copies-3 ... copies-6)
_COPIES_CLASS = {
    2: "copies-2",
    3: "copies-3",
    4: "copies-4",
    5: "copies-5",
    6: "copies-6",
}
WIDEST_STRIP_PX = 1920
# تقدير متحفظ لعرض الحرف (16px semi-bold عربي): أقل من الحقيقي، فبيزوّد النسخ مش بيقلّلها.
CHAR_PX = 6.8

PORTFOLIO_MAX_ITEMS = 5
STALE_DAYS = 3

_DAY_NAMES = {
    0: "الإثنين",
    1: "الثلاثاء",
    2: "الأربعاء",
    3: "الخميس",
    4: "الجمعة",
    5: "السبت",
    6: "الأحد",
}


def days_phrase(days: int) -> str:
    """ "النهارده" / "بكرة" / "بعد يومين" / "بعد 3 أيام" / "بعد 12 يوم"."""
    if days <= 0:
        return "النهارده"
    if days == 1:
        return "بكرة"
    if days == 2:
        return "بعد يومين"
    if days <= 10:
        return f"بعد {days} أيام"
    return f"بعد {days} يوم"


def telegram_sent_label(sent_at: Optional[str]) -> str:
    """
    "الخميس 03-12-2026 8:15 م" بتوقيت القاهرة (تاريخ + ساعة 12) من وقت الإرسال المسجل في sent_alerts.
    الوقت المسجل من غير منطقة زمنية (datetime.now على السيرفر)، والسيرفرات (GitHub Actions و
    Streamlit Cloud) على UTC، فبنعتبره UTC ونحوله للقاهرة. لو مش مقروء: بنرجع نص فاضي.
    """
    if not sent_at:
        return ""
    try:
        import pytz

        dt = datetime.fromisoformat(str(sent_at))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        dt = dt.astimezone(pytz.timezone(C.TIMEZONE))
    except Exception:  # noqa: BLE001
        return ""
    hour12 = dt.hour % 12 or 12
    suffix = "ص" if dt.hour < 12 else "م"
    # علامتا عزل LTR (U+2066/U+2069) حوالين التاريخ: من غيرهم المتصفح بيعكس ترتيب الأرقام
    # في النص العربي، فيطلع "2026-11-29" بدل "29-11-2026".
    date_txt = f"\u2066{dt:%d-%m-%Y}\u2069"
    return f"{_DAY_NAMES[dt.weekday()]} {date_txt} {hour12}:{dt:%M} {suffix}"


def general_items(
    *,
    telegram_state: str,
    telegram_sent_at: Optional[str],
    next_auction_day: str,
    next_auction_date: str,
    days_to_auction: int,
    db_state: str,
    db_name: str,
    stale_date: Optional[str] = None,
    stale_days: int = 0,
) -> List[Item]:
    """الترتيب: تليجرام، العطاء القادم، القاعدة، ثم تحذير البيانات القديمة (لو صح)."""
    items: List[Item] = []
    if telegram_state == "sent":
        label = telegram_sent_label(telegram_sent_at)
        items.append(
            ("", f"تليجرام: تم إرسال تنبيه {label}".rstrip())
            if label
            else ("", "تليجرام: تم إرسال تنبيه بأحدث تغيير في العائد")
        )
    elif telegram_state == "pending":
        items.append(("a", "تليجرام: فيه تغيير في العائد لسه ماتبعتش تنبيهه"))
    elif telegram_state == "off":
        items.append(("g", "تليجرام: التنبيهات معطلة من الإعدادات"))
    elif telegram_state == "unconfigured":
        items.append(("a", "تليجرام: مش مضبوط (التوكن أو Chat ID ناقص)"))

    items.append(
        (
            "b",
            f"العطاء القادم: {next_auction_day} {next_auction_date}، "
            f"{days_phrase(days_to_auction)}",
        )
    )

    if db_state == "bad":
        items.append(("r", "قاعدة البيانات: غير متصلة"))
    elif db_state == "fallback":
        items.append(("a", "قاعدة البيانات: SQLite (احتياطي)"))
    elif db_state == "ok":
        items.append(("", f"قاعدة البيانات: {db_name} متصلة"))

    if stale_date and stale_days > STALE_DAYS:
        items.append(
            (
                "a",
                f"البيانات آخر تحديث لها {stale_date} (منذ {stale_days} يوم) - اضغط تحديث سريع",
            )
        )
    return items


def _dot_class(days_left: int) -> str:
    if days_left < 0:
        return "r"
    if days_left <= C.LEDGER_NEAR_MATURITY_DAYS:
        return "a"
    return "g"


def portfolio_items(
    rows: Iterable[Dict[str, Any]], today: date, unlocked: bool
) -> List[Item]:
    """
    أقرب 5 أذون مفتوحة. القيمة (face_value) بتتقرا من الصف بس لو unlocked=True،
    غير كده بتتكتب •••••• وأي مبلغ في الصف مبيدخلش في النتيجة.
    """
    numbered = ledger.number_rows([dict(r) for r in rows])
    open_rows = [r for r in numbered if ledger.is_open(r)]
    open_rows.sort(key=lambda r: (r["maturity_date"], r["id"]))
    items: List[Item] = []
    for r in open_rows[:PORTFOLIO_MAX_ITEMS]:
        days_left = (r["maturity_date"] - today).days
        if unlocked and r.get("face_value") is not None:
            value = f"{float(r['face_value']):,.0f} جنيه"
        else:
            value = MASK
        if days_left < 0:
            when = f"متأخر {-days_left} يوم"
        elif days_left == 0:
            when = "يستحق النهارده"
        elif days_left == 1:
            when = "يستحق بكرة"
        else:
            when = f"يستحق بعد {days_left} يوم"
        items.append(
            (
                _dot_class(days_left),
                f"أذن رقم {ledger.display_no(r)} · القيمة {value} · {when}",
            )
        )
    return items


def _group(items: List[Item], hidden: bool = False) -> str:
    spans = "".join(
        f'<span class="it{(" " + c) if c else ""}"><i></i>{escape(t)}</span>'
        for c, t in items
    )
    return f'<div class="grp"{" aria-hidden=" + chr(34) + "true" + chr(34) if hidden else ""}>{spans}</div>'


def strip_copies(chars: int) -> int:
    """
    كام نسخة من المحتوى نحتاج في الشريط عشان الحركة تلف من غير قفزة.

    الحركة بتزحزح الشريط مقدار نسخة واحدة كل لفة. عشان الكادر يفضل مليان طول الوقت،
    لازم يفضل بعده محتوى يغطي عرض الشاشة: (copies-1) × عرض النسخة ≥ عرض الشاشة.
    لو المحتوى قصير والنسخ قليلة، بيتفضى جزء من الشريط قبل اللفة وبعدها بينط نطة باينة.
    """
    est = max(240.0, chars * CHAR_PX)
    need = math.ceil(WIDEST_STRIP_PX / est) + 1
    return max(2, min(COPIES_MAX, need))


def strip_html(
    items: List[Item], *, label: Optional[str] = None, general: bool = False
) -> str:
    """
    HTML الشريط: المحتوى مكرر كذا نسخة (strip_copies)، أول نسخة هي المقروءة
    والباقي aria-hidden عشان قارئ الشاشة يقرا مرة واحدة بس.
    """
    if not items:
        return ""
    chars = sum(len(t) + 6 for _, t in items)
    seconds = max(20, round(chars * 0.3))
    copies = strip_copies(chars)
    head = f'<div class="bc-lbl">{escape(label)}</div>' if label else ""
    cls = "bc-mq gen" if general else "bc-mq"
    groups = "".join(_group(items, hidden=(i > 0)) for i in range(copies))
    return (
        f'{head}<div class="{cls} {_COPIES_CLASS[copies]}" tabindex="0" role="region" '
        f'aria-label="{escape(label or "الحالة")}">'
        f'<div class="track" style="animation-duration:{seconds}s">'
        f"{groups}</div></div>"
    )
