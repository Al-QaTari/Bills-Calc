"""تنبيه تليجرام قبل استحقاق أذون المحفظة.

بيشتغل dry-run افتراضيًا (بيطبع بس). الإرسال الفعلي بيحتاج:
  LEDGER_ALERTS_ENABLED=1 + TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID + POSTGRES_URI
بيتشغّل من .github/workflows/ledger_alerts.yml (مجدول)، وبيفضل dry-run لحد ما المتغير LEDGER_ALERTS_ENABLED=1 يتضبط في الريبو.
"""

import os
import sys
from collections import Counter
from datetime import date

import requests

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import alert_fanout  # noqa: E402
import ledger  # noqa: E402
from timeutil import cairo_now  # noqa: E402


def send_to(text: str, chat_id: str) -> bool:
    """رسالة واحدة لمحادثة واحدة. المحادثة بتيجي من صاحب الحساب، مش من إعداد عام."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    if not token or not chat_id:
        return False
    try:
        r = requests.post(
            f"https://api.telegram.org/bot{token}/sendMessage",
            json={"chat_id": chat_id, "text": text},
            timeout=10,
        )
    except requests.RequestException as e:
        # نص الخطأ فيه الرابط (وفيه التوكن): نطبع النوع بس ونكمّل، والتنبيه بيتعاد في التشغيل الجاي
        print(f"telegram request failed: {type(e).__name__}")
        return False
    return r.ok


def send(text: str) -> bool:
    """المحادثة الواحدة القديمة (TELEGRAM_CHAT_ID): للاختبارات ولوحة الإدارة."""
    return send_to(text, os.environ.get("TELEGRAM_CHAT_ID") or "")


def _chain(e: BaseException):
    seen = []
    while e is not None and e not in seen:
        seen.append(e)
        e = e.__cause__
    return seen


def _reason(e: BaseException) -> str:
    """سبب آمن للطباعة في لوج عام: تصنيف بس، من غير نص الخطأ (ممكن فيه اسم السيرفر)."""
    root = e
    while root.__cause__ is not None:
        root = root.__cause__
    msg = (str(e) + " " + str(root)).lower()
    names = " ".join(type(x).__name__ for x in _chain(e)).lower()
    if "غير مضبوط" in msg or not os.environ.get("POSTGRES_URI"):
        return "POSTGRES_URI secret is empty or missing in this repo"
    if "modulenotfound" in names or "importerror" in names or "nosuchmodule" in names:
        mod = getattr(root, "name", None) or "?"
        return f"python module missing: {mod} ({type(root).__name__}): add it to the pip install step"
    if (
        "insufficientprivilege" in names
        or "permission denied" in msg
        or "must be owner" in msg
    ):
        return (
            "database user has no permission to add the new column: run once as the "
            "table owner: ALTER TABLE tbill_purchases ADD COLUMN IF NOT EXISTS alert_stage INTEGER, "
            "ADD COLUMN IF NOT EXISTS alerted_on DATE, ADD COLUMN IF NOT EXISTS confirmed_fields VARCHAR"
        )
    if "lock" in names or "querycanceled" in names or "statement timeout" in msg:
        return "database busy or table locked (statement timeout): will retry next run"
    if "startup parameter" in msg:
        return "server rejected startup options: POSTGRES_URI is the POOLER url, use the DIRECT url (no -pooler)"
    if "password authentication" in msg or "authentication failed" in msg:
        return "login failed: wrong user or password in POSTGRES_URI"
    if "timeout expired" in msg or "timed out" in msg:
        return "connection timed out (database waking up or unreachable)"
    if "could not translate host" in msg or "name or service" in msg:
        return "host name not found: check POSTGRES_URI"
    if "ssl" in msg:
        return "ssl problem: check sslmode in POSTGRES_URI"
    return f"{type(root).__name__} (chain: {names})"


def run(
    today: date,
    rows,
    enabled: bool,
    sender=send,
    store=None,
    prefs=None,
    notify=None,
) -> int:
    """
    بيرجع عدد التنبيهات المستحقة، أو سالب عدد اللي فشل.
    مفيش علامة "اتبعت" غير بعد نجاح الإرسال، وفي dry-run مفيش علامة خالص.

    في dry-run مفيش نص التنبيه خالص: النص فيه القيمة الاسمية والضريبة والصافي، ولوج
    Actions في ريبو عام متاح لأي حد. اللي بيتطبع عدد التنبيهات لكل مرحلة والجدول
    اللي اتقرا - كفاية للتأكد إن الليلة فيها تنبيهات، من غير أي مبلغ.
    """
    # تفضيل صاحب الدفتر (022): لو قافل تنبيهات الاستحقاق، مفيش رسالة خالص.
    # الفحص قبل أي شغل: مفيش نص بيتبني ومفيش علامة "اتبعت" بتتكتب.
    if prefs is not None and not prefs.get("maturity", True):
        print("maturity alerts are switched off for this account: nothing sent")
        return 0

    alerts = ledger.due_alerts(rows, today)
    if not enabled:
        by_stage = Counter(a["stage"] for a in alerts)
        print(
            f"[dry-run] table tbill_purchases: {len(alerts)} alert(s) due "
            "(no message sent, no amounts printed)"
        )
        for stage, count in sorted(by_stage.items()):
            print(f"[dry-run] stage {stage}: {count}")
        return len(alerts)

    failed = 0
    for a in alerts:
        text = ledger.alert_text(a)
        if sender(text):
            # Item 7(b): the same alert also becomes a row in the centre. The
            # callback is handed the alert and its text, and it writes with a
            # dedupe key of (bill, stage, day) - so tonight's run and a manual
            # re-run of it produce one row, not two.
            if notify is not None:
                try:
                    notify(a, text)
                except Exception as e:  # noqa: BLE001 - الصف الناقص مش سبب نفشّل
                    print(f"notification row failed: {type(e).__name__}")
            if store is not None:
                try:
                    store.mark_alerted(a["id"], today, a["stage"])
                except Exception as e:  # noqa: BLE001
                    print(f"sent #{a['no']} but could not mark it: {type(e).__name__}")
        else:
            failed += 1
    if failed:
        print(f"{failed} alert(s) failed to send; will retry next run")
        return -failed
    return len(alerts)


def _release(engine) -> None:
    """اتصال جديد للحساب اللي بعده.

    `app.account_id` بيتحط وقت فتح الاتصال (db_access.apply_account_context)،
    والاتصال اللي بيرجع للـ pool بيفضل شايل حساب اللي فتحه. إغلاق الـ pool بين
    الحسابات بيضمن إن كل حساب بياخد اتصال جديد بالمعرّف الصح، بدل ما استعلام حساب
    يمشي على اتصال حساب تاني. sqlite في الاختبارات قاعدة في الذاكرة وإغلاقها
    بيمسحها، فالإغلاق لبوستجريس بس.
    """
    try:
        if getattr(getattr(engine, "dialect", None), "name", "") == "postgresql":
            engine.dispose()
    except Exception:  # noqa: BLE001 - الإغلاق مش سبب نفشّل التشغيل
        pass


def fan_out(
    today, people, enabled, store_for, sender_for, release=None, notify_for=None
) -> dict:
    """المرور على الحسابات: كل واحد بياخد تنبيهاته هو، وفشل واحد مايوقفش الباقي.

    `store_for(person)` بيرجّع دفتر الحساب ده، و`sender_for(person)` بيرجّع دالة
    إرسال لمحادثته. الاختبارات بتستبدل الاتنين بحاجات وهمية، فكل فرع بيتجرب من
    غير تيليجرام ومن غير قاعدة.
    """
    due = failed = checked = switched_off = 0
    for person in people:
        if not person.notify_maturity:
            # البند 2: من غير أي استعلام على دفتره.
            switched_off += 1
            continue
        checked += 1
        try:
            store = store_for(person)
            n = run(
                today,
                store.list_all(),
                enabled,
                sender=sender_for(person),
                store=store,
                prefs={"maturity": True},
                notify=None if notify_for is None else notify_for(person),
            )
        except Exception as e:  # noqa: BLE001  (من غير تفاصيل اتصال في اللوج)
            # حساب واحد فشل: الباقي بيكمّل، واللي فشل مش بيتعلم "اتبعت" فيتعاد بكره.
            print(
                f"ledger unavailable for one account: {_reason(e)}. nothing sent for it."
            )
            failed += 1
            continue
        finally:
            if release is not None:
                release()
        if n < 0:
            failed += 1
        else:
            due += n
    return {
        "due": due,
        "failed": failed,
        "checked": checked,
        "switched_off": switched_off,
    }


def main() -> int:
    enabled = os.environ.get("LEDGER_ALERTS_ENABLED") == "1"
    engine = None
    try:
        engine = ledger._get_engine()
    except Exception as e:  # noqa: BLE001  (من غير تفاصيل اتصال في اللوج)
        # مش بنقف هنا: قائمة المستلمين بترجع للمحادثة الواحدة القديمة، والـ store
        # اللي جاي هو اللي بيقول إن القاعدة مش متاحة بالرسالة المفهومة.
        print(f"ledger engine unavailable: {_reason(e)}")

    people = alert_fanout.recipients(engine)
    if not people:
        # مفيش محادثة لأي حساب، ومفيش TELEGRAM_CHAT_ID قديم: مفيش حد يتبعتله.
        # لو السبب إن القاعدة نفسها مش متاحة، ده فشل إعداد مش "مفيش تنبيهات".
        print("no account has a linked Telegram chat: nothing sent.")
        return 1 if engine is None else 0

    def store_for(person):
        return (
            ledger.LedgerStore()
            if person.account_id is None
            else ledger.LedgerStore(engine=engine, account_id=person.account_id)
        )

    def notify_for(person):
        """صف المركز لإذن واحد: المفتاح (الإذن، المرحلة، اليوم) لكل حساب."""

        def write(alert, text):
            key = alert_fanout.dedupe_key(
                f"maturity|{alert.get('id')}|{alert.get('stage')}|{cairo_now().date()}",
                person,
            )
            alert_fanout.write_notification(
                engine,
                person,
                category="maturity",
                title="إذن يقترب من الاستحقاق",
                subtitle=text,
                key=key,
            )

        return write

    counts = fan_out(
        cairo_now().date(),
        people,
        enabled,
        store_for=store_for,
        sender_for=lambda person: (lambda text: send_to(text, person.chat_id)),
        release=lambda: _release(engine),
        notify_for=notify_for,
    )

    print(
        f"alerts due: {counts['due']}, accounts checked: {counts['checked']}, "
        f"switched off: {counts['switched_off']}, mode: {'SEND' if enabled else 'DRY-RUN'}"
    )
    if counts["failed"]:
        print(f"accounts that failed: {counts['failed']}; they are retried next run")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
