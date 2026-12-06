"""
شريطان متحركان في أول الصفحة (CSS بس، من غير JavaScript):
- شريط الحالة العام: تليجرام، العطاء القادم، حالة القاعدة، وتحذير البيانات القديمة (لما يكون صحيح بس).
- شريط "محفظتي": أقرب 5 أذون مفتوحة. القيمة بتظهر •••••• لحد ما الدفتر يتفتح بالباسورد.

الدوال هنا نقية (من غير Streamlit ولا قاعدة بيانات) عشان تتختبر لوحدها.
مهم للخصوصية: دالة portfolio_items مبتستخدمش أي مبلغ إلا لو unlocked=True.
"""

from __future__ import annotations

import math
from datetime import date, datetime, timedelta, timezone
from html import escape
from typing import Any, Dict, Iterable, List, Optional, Tuple

import constants as C
import ledger
from utils import counted, format_date, isolate_ltr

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

# آخر تشغيل للزناد: لو عدّى ده من غير تشغيل واحد يبقى الزناد نفسه واقف، مش السوق.
# أطول فجوة طبيعية بين تشغيلين 20 ساعة (12 الظهر → 8 الصبح)، فـ30 ساعة معناها إن
# تشغيلة كاملة اتسقطت.
GATE_STALE_HOURS = 30
# أيام العطاء: الأحد والخميس (weekday(): الإثنين = 0).
AUCTION_WEEKDAYS = (6, 3)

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
    """ "اليوم" / "غدًا" / "بعد يومين" / "بعد 3 أيام" / "بعد 12 يومًا"."""
    if days <= 0:
        return "اليوم"
    if days == 1:
        return "غدًا"
    if days == 2:
        return "بعد يومين"
    return "بعد " + counted(days, "day")


def telegram_sent_label(sent_at: Optional[str]) -> str:
    """
    "الخميس 03/12/2026 8:15 م" بتوقيت القاهرة (تاريخ + ساعة 12) من وقت الإرسال المسجل في sent_alerts.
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
    date_txt = isolate_ltr(format_date(dt))
    return f"{_DAY_NAMES[dt.weekday()]} {date_txt} {hour12}:{dt:%M} {suffix}"


def _as_cairo(value: Any) -> Optional[datetime]:
    """وقت من القاعدة (نص ISO أو datetime) بتوقيت القاهرة، أو None لو مش مقروء.

    الوقت المسجل من غير منطقة زمنية بيتعامل إنه UTC، لأن السيرفرات (GitHub Actions
    وStreamlit Cloud) على UTC.
    """
    if not value:
        return None
    try:
        import pytz

        dt = (
            value if isinstance(value, datetime) else datetime.fromisoformat(str(value))
        )
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(pytz.timezone(C.TIMEZONE))
    except Exception:  # noqa: BLE001
        return None


def short_stamp(value: Any) -> str:
    """ "05/12 · 5:15 م": تاريخ من غير سنة وساعة 12. فاضي لو مش مقروء."""
    dt = _as_cairo(value)
    if dt is None:
        return ""
    hour12 = dt.hour % 12 or 12
    suffix = "ص" if dt.hour < 12 else "م"
    # عزل LTR حوالين التاريخ: من غيره المتصفح بيعكس ترتيب الأرقام جوه نص عربي
    return f"{isolate_ltr(f'{dt:%d/%m}')} · {hour12}:{dt:%M} {suffix}"


def last_passed_auction_day(today: date) -> date:
    """آخر يوم عطاء (أحد/خميس) عدّى بالكامل، يعني قبل النهارده.

    مش بنحسب النهارده نفسه: يوم العطاء النتائج بتطلع بعد الضهر، فلو حسبناه كان
    الشريط يحمر كل أحد وخميس الساعة 4 قبل ما البيانات تنزل.
    """
    day = today - timedelta(days=1)
    for _ in range(7):
        if day.weekday() in AUCTION_WEEKDAYS:
            return day
        day -= timedelta(days=1)
    return day


def pipeline_item(
    *,
    gate_run_at: Any,
    last_session_date: Optional[date],
    now: datetime,
    gate_decision: Optional[str] = None,
    gate_reason: Optional[str] = None,
    stale_hours: int = GATE_STALE_HOURS,
) -> Item:
    """عنصر «آخر تشغيل» في الشريط العام.

    النصوص دي فصحى زي باقي الشريط (طلب المستخدم توحيد الفصحى في كل الشاشات).
    مبنقولش سبب إلا لما
    نكون عارفينه فعلًا: سبب فشل التشغيلة بيتسجل وقت الفشل، وفي حالة «مفيش
    تشغيل» بنقول الحقيقة ومكان المتابعة بس، لأن السبب في cron-job.org أو GitHub
    والتطبيق مش شايفه.
    """
    stamp = short_stamp(gate_run_at)
    if not stamp:
        # السجل بيتكتب أول تشغيلة مجدولة بعد تطبيق التحديث. لحد ساعتها مفيش حكم.
        return ("g", "لا يوجد تشغيل مسجّل بعد")

    if (gate_decision or "").strip().lower() == "failed":
        return (
            "r",
            "فشل آخر تشغيل: " + ((gate_reason or "").strip() or "سبب غير مسجّل"),
        )

    run_at = _as_cairo(gate_run_at)
    if run_at is not None and now.tzinfo is not None:
        hours = int((now - run_at).total_seconds() // 3600)
        if hours >= stale_hours:
            return (
                "r",
                f"لا يوجد تشغيل منذ {stale_hours} ساعة · تحقّق من cron-job.org",
            )

    expected = last_passed_auction_day(now.date())
    if last_session_date is None:
        return ("r", "لم تُسجَّل جلسة جديدة")
    if last_session_date < expected:
        return (
            "r",
            f"لم تُسجَّل جلسة جديدة منذ \u2066{last_session_date:%d/%m}\u2069",
        )
    return ("", f"آخر تشغيل: {stamp}")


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
    gate_run_at: Any = None,
    gate_decision: Optional[str] = None,
    gate_reason: Optional[str] = None,
    last_session_date: Optional[date] = None,
    now: Optional[datetime] = None,
) -> List[Item]:
    """الترتيب: تليجرام، العطاء القادم، القاعدة، آخر تشغيل، ثم تحذير البيانات القديمة (لو صح)."""
    if now is None:
        import pytz

        now = datetime.now(pytz.timezone(C.TIMEZONE))
    items: List[Item] = []
    if telegram_state == "sent":
        label = telegram_sent_label(telegram_sent_at)
        items.append(
            ("", f"تليجرام: تم إرسال تنبيه {label}".rstrip())
            if label
            else ("", "تليجرام: تم إرسال تنبيه بأحدث تغيير في العائد")
        )
    elif telegram_state == "pending":
        items.append(("a", "تليجرام: هناك تغيير في العائد لم يُرسل تنبيهه بعد"))
    elif telegram_state == "off":
        items.append(("g", "تليجرام: التنبيهات معطلة من الإعدادات"))
    elif telegram_state == "unconfigured":
        items.append(("a", "تليجرام: غير مهيأ (رمز البوت أو معرّف المحادثة مفقود)"))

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
        items.append(("a", "قاعدة البيانات: SQLite (احتياطية)"))
    elif db_state == "ok":
        items.append(("", f"قاعدة البيانات: {db_name} متصلة"))

    pipeline = pipeline_item(
        gate_run_at=gate_run_at,
        gate_decision=gate_decision,
        gate_reason=gate_reason,
        last_session_date=last_session_date,
        now=now,
    )
    items.append(pipeline)

    # تحذير البيانات القديمة مبيتكررش لو عنصر «آخر تشغيل» أحمر: نفس الحقيقة (جلسة
    # ناقصة) بتبقى مكتوبة فيه بالتاريخ، فمفيش سطر تاني يقول نفس الكلام.
    if stale_date and stale_days > STALE_DAYS and pipeline[0] != "r":
        items.append(
            (
                "a",
                f"آخر تحديث للبيانات: {isolate_ltr(stale_date)} "
                f"(منذ {counted(stale_days, 'day')}) - تحتاج إلى تحديث شامل",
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
            when = "متأخر " + counted(-days_left, "day")
        elif days_left == 0:
            when = "يستحق اليوم"
        elif days_left == 1:
            when = "يستحق غدًا"
        else:
            when = "يستحق بعد " + counted(days_left, "day")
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
    aria = ' aria-hidden="true"' if hidden else ""
    return f'<div class="grp"{aria}>{spans}</div>'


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
