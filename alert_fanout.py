"""من بياخد التنبيه: حساب واحد زي الأول، أو كل حساب له محادثة تيليجرام.

قبل الملف ده كان كل تنبيه بيتبعت لمحادثة واحدة (TELEGRAM_CHAT_ID): تنبيهات
الاستحقاق بتقرا دفتر حساب واحد، وتنبيهات العائد مش بتقرا أي حساب أصلًا. أول ما
يبقى فيه عملاء، ده معناه إن العميل مابيوصلهوش تنبيه عن أذونه ولا عن السوق، وإن
الرقم الوحيد اللي بيتحكم في ده هو رقم صاحب البرنامج.

القواعد اللي الملف ده بيحملها، واللي الاختبارات بتثبتها:

1. المصدر هو جدول `accounts`: صاحب البرنامج زي أي حد، بياخد على `telegram_chat_id`
   بتاعه، ومفتاحه في منع التكرار هو نفسه القديم بالحرف - فسلوكه مايتغيرش.
2. حساب من غير محادثة، أو قافل النوع ده من التنبيهات، بيتخطى من غير أي استعلام
   إضافي: قائمة المستلمين استعلام واحد، والاستعلامات التقيلة (دفتر كل حساب)
   بتحصل للحساب اللي هيتكلم بس.
3. حساب موقوف أو محظور أو لسه مستني موافقة مابيتبعتلهوش حاجة، حتى لو عنده محادثة
   مربوطة: الحالة بتقول إنه مش شغال، والتنبيه عن أذون حد مش بياخدها في الوقت ده
   مش خدمة.
4. فشل الإرسال لحساب واحد مايوقفش الباقي، ومايتسجلش "اتبعت" - فالتشغيل اللي بعده
   بيحاول تاني، زي المسار القديم بالظبط.
5. أي تعذّر في قراءة `accounts` (قاعدة قديمة، أو الجدول لسه ما اتعملش) بيرجّع
   المستلم الوحيد القديم من TELEGRAM_CHAT_ID، مش صفر مستلمين: البرنامج مايسكتش عن
   صاحبه بسبب جدول ناقص.

مفيش أي مبلغ في الملف ده: الرسالة بتتبني عند المستدعي من صفوف الحساب اللي
بيتبعتله، والاختبارات بتثبت إن مبلغ حساب مش بيبان في رسالة حساب تاني.
"""

from __future__ import annotations

import hashlib
import logging
import os
from typing import Any, Dict, List, NamedTuple, Optional

from sqlalchemy import text

logger = logging.getLogger(__name__)

# الحالات اللي بتستقبل تنبيهات: شغال، أو لسه في مهلة القراءة بعد الاشتراك.
# pendingApproval/suspended/blocked مستبعدين عن قصد (البند 3 فوق).
RECIPIENT_STATES = ("active", "readOnly", "expired")

# مفتاح نوع التنبيه في منع التكرار (نفس الأنواع اللي كانت في الملف القديم).
MARKET = "market"


class Recipient(NamedTuple):
    """حساب واحد ومحادثته وتفضيلاته. `is_admin` بيحدد شكل مفتاح منع التكرار."""

    account_id: Optional[str]
    chat_id: str
    notify_market: bool
    notify_maturity: bool
    is_admin: bool

    def wants(self, kind: str) -> bool:
        return self.notify_market if kind == MARKET else self.notify_maturity


def env_recipient() -> Optional[Recipient]:
    """المستلم الوحيد القديم: TELEGRAM_CHAT_ID. None لو المتغير مش مضبوط."""
    chat_id = (os.environ.get("TELEGRAM_CHAT_ID") or "").strip()
    if not chat_id:
        return None
    # مفيش حساب معروف، فالمفتاح هو القديم بالحرف (البند 1 و5).
    return Recipient(
        account_id=None,
        chat_id=chat_id,
        notify_market=True,
        notify_maturity=True,
        is_admin=True,
    )


def gate_open(engine) -> bool:
    """
    هل بوابة العملاء مفتوحة؟ (البند 7)

    البوابة مقفولة معناها إن الإصدار ده مالوش عملاء، فماحدش غير صاحب البرنامج
    ياخد تنبيه. أي تعذّر في القراءة - جدول ناقص، دور من غير صلاحية، قاعدة قديمة -
    بيتقرا "مقفولة"، زي gate.ts بالحرف: بوابة مش مقروءة مش مفتوحة.
    """
    if engine is None:
        return False
    dialect = getattr(getattr(engine, "dialect", None), "name", "")
    sql = (
        "select customer_gate_open()"
        if dialect == "postgresql"
        else "select value from app_settings where key = 'multi_account_enabled'"
    )
    try:
        with engine.connect() as conn:
            row = conn.execute(text(sql)).fetchone()
    except Exception:  # noqa: BLE001 - قاعدة قديمة أو دور من غير صلاحية: مقفولة
        return False
    if row is None:
        return False
    value = row[0]
    if isinstance(value, bool):
        return value
    return str(value).strip() == "1"


def recipients(engine) -> List[Recipient]:
    """
    كل حساب بياخد تنبيهات، باستعلام واحد.

    محرك مش موجود (تشغيل من غير قاعدة) أو جدول accounts مش موجود أو قراءة فاشلة:
    بنرجّع المستلم القديم بس، وده اللي بيحفظ سلوك صاحب البرنامج زي ما هو.
    """
    fallback = env_recipient()
    if engine is None:
        return [fallback] if fallback else []
    # الحالات ثابتة في الملف، فبتتحط في النص مباشرة: قائمة مربوطة بـ any() بتختلف
    # بين السائقين (sqlite في الاختبارات، psycopg2 في الإنتاج) والنص واحد عندهم.
    states = ", ".join("'%s'" % state for state in RECIPIENT_STATES)
    try:
        with engine.connect() as conn:
            rows = conn.execute(text(_recipient_query(engine, states))).fetchall()
    except Exception as e:  # noqa: BLE001 - قاعدة قديمة أو جدول ناقص: المسار القديم
        logger.warning(
            "تعذر قراءة الحسابات اللي ليها محادثة (%s): هستخدم المحادثة الواحدة القديمة",
            type(e).__name__,
        )
        return [fallback] if fallback else []

    people: List[Recipient] = []
    for row in rows:
        people.append(
            Recipient(
                account_id=str(row[0]),
                chat_id=str(row[1]),
                # العمود ممكن يكون NULL على صف قديم: الافتراضي مفعّل، زي 022.
                notify_market=True if row[2] is None else bool(row[2]),
                notify_maturity=True if row[3] is None else bool(row[3]),
                is_admin=bool(row[4]),
            )
        )
    if people and not gate_open(engine):
        # البوابة مقفولة: التنبيه لصاحب البرنامج بس. العميل اللي لسه في الجدول
        # مابيتبعتلوش حاجة لحد ما البوابة تفتح (البند 7).
        owners = [person for person in people if person.is_admin]
        if owners:
            return owners
        return [fallback] if fallback else []
    if people:
        return people
    # الجدول موجود وفاضي أو كل الحسابات من غير محادثة: مفيش حد يتبعتله. لو فيه
    # TELEGRAM_CHAT_ID قديم مضبوط، صاحبه لسه بيستقبل - عشان ما نسكتش عنه.
    return [fallback] if fallback else []


def _recipient_query(engine, states: str) -> str:
    """
    استعلام المستلمين: دالة security definer على بوستجريس، والجدول مباشرة على sqlite.

    سياسة `accounts_py` في 032 بتحجب كل صف عن دور الموقع (bills_py) إلا صف الحساب
    اللي `app.account_id` بيقول عليه، فقراءة `accounts` من محرك الموقع بترجع صف
    صاحب البرنامج وبس - وده اللي خلّى تنبيهات العملاء ماتوصلش أصلًا. الدالة
    `alert_recipients()` (ترحيل 041) بتشتغل بصلاحية مالك الجداول وبترجع نفس الأعمدة.
    sqlite في الاختبارات مالهاش سياسات ولا دوال، فبيفضل الاستعلام المباشر.
    """
    if getattr(getattr(engine, "dialect", None), "name", "") == "postgresql":
        return (
            "select id, telegram_chat_id, notify_market, notify_maturity, is_admin "
            "from alert_recipients()"
        )
    return (
        "select cast(id as text) as id, telegram_chat_id, notify_market, notify_maturity, is_admin "
        "from accounts "
        "where telegram_chat_id is not null and telegram_chat_id <> '' "
        f"and state in ({states}) "
        "order by is_admin desc, created_at, id"
    )


def dedupe_key(base_hash: str, recipient: Recipient) -> str:
    """
    مفتاح "اتبعت قبل كده" للحساب ده.

    صاحب البرنامج بياخد المفتاح القديم بالحرف، فصفوفه في sent_alerts مايتغيروش.
    أي حساب تاني بياخد مفتاح مشتق من المفتاح + معرّفه، فتنبيه واحد للسوق بيتسجل
    لكل حساب لوحده (وإلا أول حساب بياخده بيمنع الباقي).

    الطول مش تفصيلة: العمود `alert_hash VARCHAR(64)` (python_side_tables.sql).
    الصيغة القديمة `{base}:{account_id}` كانت 32 + 1 + 36 = 69 حرف، فالإدخال كان
    بيفشل على بوستجريس لكل حساب عميل، ومنع التكرار ماكانش بيتسجل، والتنبيه نفسه
    كان بيتبعت تاني كل تشغيل. sha256 مقصوص على 64 حرف بيدخل العمود دايمًا ولسه
    فريد لكل حساب.
    """
    if recipient.is_admin or recipient.account_id is None:
        return base_hash
    digest = hashlib.sha256(
        f"{base_hash}:{recipient.account_id}".encode("utf-8")
    ).hexdigest()
    return digest


def write_notification(
    engine,
    recipient: Recipient,
    *,
    category: str,
    title: str,
    subtitle: str,
    key: str,
    created_at: str | None = None,
) -> bool:
    """
    صف واحد في مركز التنبيهات لنفس الحدث اللي بيتبعت في تيليجرام.

    نفس المفتاح اللي في `sent_alerts` بيتحط في `dedupe_key`، والفهرس الفريد في
    ترحيل 051 بيمنع التكرار: تشغيل تاني للـworkflow بيكتب صفر صفوف، والرسالة
    مابتتبعتش تاني كمان - الحدث الواحد = صف واحد + رسالة واحدة.

    الكتابة بدالة security definer (`write_notification`) لأن `notifications`
    عليها RLS وسياستها لصاحب الصف بس، والـfan-out بيكتب لحساب مش الحساب اللي
    الاتصال مفتوح عليه.

    الفشل هنا مايوقفش الإرسال: صف المركز نقص أهون من رسالة تيليجرام ماتتبعتش.
    """
    if engine is None or recipient.account_id is None:
        return False
    params = {
        "account": recipient.account_id,
        "category": category,
        "title": title,
        "subtitle": subtitle,
        "key": key,
    }
    if created_at:
        # The event's own date, not the run's. A market alert stays live until a
        # newer session is posted for its tenor, so a row written today for a
        # 24 December auction used to read 30/12/2026 in the app.
        statement = text(
            "select write_notification("
            "cast(:account as uuid), :category, :title, :subtitle, :key, "
            "cast(:created as timestamptz))"
        )
        params["created"] = created_at
    else:
        statement = text(
            "select write_notification("
            "cast(:account as uuid), :category, :title, :subtitle, :key)"
        )
    try:
        with engine.begin() as conn:
            conn.execute(statement, params)
        return True
    except Exception as e:  # noqa: BLE001 - نقص صف مش سبب نفشّل التشغيل
        logger.warning("تعذر كتابة تنبيه في المركز (%s)", type(e).__name__)
        return False


def summary(people: List[Recipient], kind: str) -> Dict[str, Any]:
    """أرقام للّوج فقط: كام حساب، وكام واحد مفعّل النوع ده. من غير أي معرّف."""
    wanted = [p for p in people if p.wants(kind)]
    return {"recipients": len(people), "wanted": len(wanted), "kind": kind}
