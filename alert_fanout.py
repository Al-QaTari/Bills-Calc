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
MATURITY = "maturity"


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
            rows = conn.execute(
                text(
                    "select cast(id as text) as id, telegram_chat_id, notify_market, notify_maturity, is_admin "
                    "from accounts "
                    "where telegram_chat_id is not null and telegram_chat_id <> '' "
                    f"and state in ({states}) "
                    "order by is_admin desc, created_at, id"
                )
            ).fetchall()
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
    if people:
        return people
    # الجدول موجود وفاضي أو كل الحسابات من غير محادثة: مفيش حد يتبعتله. لو فيه
    # TELEGRAM_CHAT_ID قديم مضبوط، صاحبه لسه بيستقبل - عشان ما نسكتش عنه.
    return [fallback] if fallback else []


def dedupe_key(base_hash: str, recipient: Recipient) -> str:
    """
    مفتاح "اتبعت قبل كده" للحساب ده.

    صاحب البرنامج بياخد المفتاح القديم بالحرف، فصفوفه في sent_alerts مايتغيروش.
    أي حساب تاني بياخد المفتاح + معرّفه، فتنبيه واحد للسوق بيتسجل لكل حساب لوحده
    (وإلا أول حساب بياخده بيمنع الباقي).
    """
    if recipient.is_admin or recipient.account_id is None:
        return base_hash
    return f"{base_hash}:{recipient.account_id}"


def chat_id_for(engine, account_id: Optional[str]) -> Optional[str]:
    """محادثة حساب واحد، للاستخدام في مسار الإرسال اليدوي من لوحة الإدارة."""
    if engine is None or account_id is None:
        return None
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text("select telegram_chat_id from accounts where id = :id"),
                {"id": account_id},
            ).fetchone()
    except Exception as e:  # noqa: BLE001
        logger.warning("تعذر قراءة محادثة الحساب (%s)", type(e).__name__)
        return None
    value = row[0] if row else None
    return str(value) if value else None


def summary(people: List[Recipient], kind: str) -> Dict[str, Any]:
    """أرقام للّوج فقط: كام حساب، وكام واحد مفعّل النوع ده. من غير أي معرّف."""
    wanted = [p for p in people if p.wants(kind)]
    return {"recipients": len(people), "wanted": len(wanted), "kind": kind}
