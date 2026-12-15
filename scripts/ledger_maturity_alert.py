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

import ledger  # noqa: E402
from timeutil import cairo_now  # noqa: E402


def send(text: str) -> bool:
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID")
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


def run(today: date, rows, enabled: bool, sender=send, store=None, prefs=None) -> int:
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


def main() -> int:
    enabled = os.environ.get("LEDGER_ALERTS_ENABLED") == "1"
    try:
        store = ledger.LedgerStore()
        rows = store.list_all()
    except Exception as e:  # noqa: BLE001  (من غير تفاصيل اتصال في اللوج)
        print(f"ledger unavailable: {_reason(e)}. nothing sent.")
        return 1
    n = run(
        cairo_now().date(),
        rows,
        enabled,
        store=store,
        prefs=store.notification_prefs(),
    )
    if n < 0:
        return 1
    print(f"alerts due: {n}, mode: {'SEND' if enabled else 'DRY-RUN'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
