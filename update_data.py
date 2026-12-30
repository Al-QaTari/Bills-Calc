"""
update_data.py
"""

import argparse
import asyncio
import contextlib
import hashlib
import json
import logging
import os
import platform
import sys
import traceback
from datetime import date, datetime, time, timedelta
from html import escape
from pathlib import Path
from typing import Any, Dict, List, Optional

import requests
from sqlalchemy import text

import alert_fanout
import db_access
from constants import alerts_enabled
from scrape_guards import PartialScrapeError
from timeutil import cairo_now
from ui.strips import last_passed_auction_day

# ---------------------------
# إعداد مسار المشروع بأمان
# ---------------------------
# أدخل مسار الملف الحالي (دليل المشروع) في بداية sys.path لضمان استيراد الملفات المحلية أولًا
PROJECT_DIR = Path(__file__).resolve().parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))


# ---------------------------
# context manager لكتم Streamlit
# ---------------------------
@contextlib.contextmanager
def suppress_streamlit_warnings():
    """
    كتم مخرجات Streamlit عند التشغيل خارج بيئة Streamlit.
    افترضنا أن المتغير STREAMLIT_RUN يُعيّن إلى "true" عندما يكون داخل Streamlit.
    """
    run_flag = os.environ.get("STREAMLIT_RUN", "").lower()
    if run_flag == "true":
        # داخل Streamlit — لا تقم بالصّمت
        yield
    else:
        # خارجه — كتم المخرجات
        with open(os.devnull, "w") as devnull, contextlib.redirect_stdout(
            devnull
        ), contextlib.redirect_stderr(devnull):
            yield


# ---------------------------
# استيرادات مع تحقّق ومرونة
# ---------------------------
SENTRY_AVAILABLE = False
DOTENV_AVAILABLE = False
CUSTOM_MODULES_AVAILABLE = False
DB_MANAGERS = {}

try:
    import importlib.util

    if importlib.util.find_spec("sentry_sdk") is not None:
        import sentry_sdk  # type: ignore

        SENTRY_AVAILABLE = True
except Exception:
    # سنسجّل التحذير لاحقًا عبر logger
    SENTRY_AVAILABLE = False

try:
    from dotenv import load_dotenv  # type: ignore

    DOTENV_AVAILABLE = True
except Exception:
    DOTENV_AVAILABLE = False

# حاول استيراد الوحدات المخصصة (قد تكون غير موجودة في بيئة التطوير المحلية)
CbeScraper = None
fetch_and_update_data_async = None
PostgresDBManager = None
SQLiteDBManager = None

try:
    from cbe_scraper import CbeScraper, fetch_and_update_data_async  # type: ignore
    from db_manager import SQLiteDBManager  # type: ignore
    from postgres_manager import PostgresDBManager  # type: ignore

    CUSTOM_MODULES_AVAILABLE = True
except Exception as e:
    # سنعرض رسالة عند التشغيل إذا كانت هذه الوحدات مطلوبة
    CUSTOM_MODULES_AVAILABLE = False
    missing_custom_modules_error = e  # للتشخيص لاحقًا

# ---------------------------
# إعداد logging
# ---------------------------
# حاول استخدام setup_logging من utils إذا متوفر، وإلا استخدم basicConfig
try:
    from utils import setup_logging  # type: ignore

    setup_logging(level=logging.INFO)
    # خفف مستوى تحذيرات Streamlit لو متوفر
    logging.getLogger("streamlit").setLevel(logging.ERROR)
    logging.getLogger("streamlit.runtime.caching.cache_data_api").setLevel(
        logging.ERROR
    )
    logging.getLogger(
        "streamlit.runtime.scriptrunner_utils.script_run_context"
    ).setLevel(logging.ERROR)
except Exception:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
    )

logger = logging.getLogger(__name__)

# ---------------------------
# ثوابت وإعدادات عامة
# ---------------------------
_MAX_FAILURES = 5

ALERT_CACHE_FILE = PROJECT_DIR / "sent_alerts_cache.json"
CACHE_DURATION = 24  # ساعات
# session واحد لإعادة استخدام الاتصالات
HTTP_SESSION = requests.Session()
HTTP_SESSION.headers.update({"User-Agent": "cbe-updater/1.0"})


# ---------------------------
# أدوات إدارة كاش التنبيهات
# ---------------------------
class AlertManager:
    def __init__(self, cache_file: Path = ALERT_CACHE_FILE, engine=None):
        self.cache_file = cache_file
        # قاعدة البيانات هي المصدر الدائم لتنبيهات أُرسلت (الملف المحلي يضيع مع كل
        # تشغيل جديد على GitHub Actions أو إعادة تشغيل Streamlit Cloud)
        self.engine = engine
        self._init_db_table()
        self.cache: Dict[str, Any] = self._load_cache()

    def _init_db_table(self):
        """فحص جدول التنبيهات. الإنشاء ملك الترحيلات، والتطبيق مابينشئش جداول.

        الجدول ناقص يعني كل تنبيه ممكن يتبعت مرتين، وده عيب حقيقي في الفلوس
        والثقة، فبنقف برسالة واضحة بدل ما نكمل بالملف المحلي في صمت.
        """
        if self.engine is None:
            return
        try:
            db_access.require_schema(
                self.engine,
                "sent_alerts",
                ("alert_hash", "sent_at"),
                migration="scripts/sql/python_side_tables.sql",
            )
        except db_access.SchemaMissing as e:
            raise RuntimeError(f"{e} تنبيهات تيليجرام محتاجة الجدول ده.") from e
        except Exception as e:  # noqa: BLE001
            # قاعدة مش متاحة مش نفس الجدول الناقص: بنكمّل بالملف المحلي زي الأول.
            logger.warning(f"تعذر قراءة جدول التنبيهات من القاعدة ({type(e).__name__})")
            self.engine = None

    def _db_has(self, alert_hash: str) -> bool:
        if self.engine is None:
            return False
        try:
            with self.engine.connect() as conn:
                row = conn.execute(
                    text("SELECT 1 FROM sent_alerts WHERE alert_hash = :h"),
                    {"h": alert_hash},
                ).fetchone()
            return row is not None
        except Exception as e:  # noqa: BLE001
            # نص الاستثناء مش بيتطبع: فيه رابط القاعدة، والرابط فيه كلمة السر.
            # والفشل هنا مش تفصيلة: من غير قراءة، التنبيه اللي اتبعت قبل كده
            # بيبان جديد، فبيتبعت تاني لنفس الناس. لازم يبان في اللوج كخطأ.
            logger.error(
                "تعذر قراءة جدول التنبيهات (%s): مش قادر أتأكد إن التنبيه اتبعت "
                "قبل كده، فهيتعاد إرساله",
                type(e).__name__,
            )
            return False

    def _db_mark(self, alert_hash: str) -> Optional[bool]:
        """يسجل التنبيه في القاعدة.

        True لو اتسجل، False لو المحاولة فشلت، None لو مفيش قاعدة أصلًا. نص
        الاستثناء مش بيتطبع: فيه رابط القاعدة، والرابط فيه كلمة السر.
        """
        if self.engine is None:
            return None
        try:
            with self.engine.begin() as conn:
                conn.execute(
                    text(
                        "INSERT INTO sent_alerts (alert_hash, sent_at) "
                        "VALUES (:h, :t) ON CONFLICT (alert_hash) DO NOTHING"
                    ),
                    {"h": alert_hash, "t": datetime.now().isoformat()},
                )
            return True
        except Exception as e:  # noqa: BLE001
            logger.warning("تعذر حفظ التنبيه في القاعدة (%s)", type(e).__name__)
            return False

    def _load_cache(self) -> Dict[str, Any]:
        try:
            if not self.cache_file.exists():
                return {"alerts": {}}
            with self.cache_file.open("r", encoding="utf-8") as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            logger.warning(
                f"تحذير: فشل قراءة كاش التنبيهات ({e}) — سيتم إعادة إنشاء الملف."
            )
            return {"alerts": {}}

    def _save_cache_atomic(self):
        """حفظ آمن: اكتب في ملف مؤقت ثم استبدل (atomic replace)"""
        try:
            tmp = self.cache_file.with_suffix(".tmp")
            with tmp.open("w", encoding="utf-8") as f:
                json.dump(self.cache, f, ensure_ascii=False, indent=2)
            tmp.replace(self.cache_file)
        except Exception as e:
            logger.error(f"فشل حفظ كاش التنبيهات: {e}")

    def _generate_hash(self, alert: Dict[str, Any]) -> str:
        try:
            cp = float(alert.get("change_percent") or 0)
        except (ValueError, TypeError):
            cp = 0.0
        tenor = str(alert.get("tenor") or "")
        ld = str(alert.get("latest_date") or "")
        pd = str(alert.get("previous_date") or "")
        key = f"{tenor}_{ld}_{pd}_{cp:.2f}"
        return hashlib.md5(key.encode("utf-8")).hexdigest()

    def _cleanup_old_entries(self):
        cutoff_time = datetime.now() - timedelta(hours=CACHE_DURATION)
        cleaned_alerts = {}
        for alert_hash, data in self.cache.get("alerts", {}).items():
            try:
                ts = data.get("timestamp")
                if not ts:
                    continue
                if datetime.fromisoformat(ts) > cutoff_time:
                    cleaned_alerts[alert_hash] = data
            except (KeyError, ValueError):
                continue
        self.cache["alerts"] = cleaned_alerts

    def _key(self, alert: Dict[str, Any], recipient=None) -> str:
        """مفتاح "اتبعت" للحساب ده.

        صاحب البرنامج بياخد المفتاح القديم بالحرف (فصفوفه في sent_alerts مايتغيروش)،
        وأي حساب تاني بياخد المفتاح + معرّفه: تنبيه سوق واحد بيتسجل لكل حساب لوحده،
        وإلا أول حساب بياخده بيمنع الباقي.
        """
        base = self._generate_hash(alert)
        return base if recipient is None else alert_fanout.dedupe_key(base, recipient)

    def alert_key(self, alert: Dict[str, Any], recipient=None) -> str:
        """The dedupe key for this alert and this account, for the centre's row."""
        return self._key(alert, recipient)

    def is_duplicate(self, alert: Dict[str, Any], recipient=None) -> bool:
        self._cleanup_old_entries()
        h = self._key(alert, recipient)
        return h in self.cache.get("alerts", {}) or self._db_has(h)

    def mark_sent(self, alert: Dict[str, Any], recipient=None):
        alert_hash = self._key(alert, recipient)
        self.cache.setdefault("alerts", {})[alert_hash] = {
            "timestamp": datetime.now().isoformat()
        }
        # القاعدة الأول: ملف الكاش محلي وبيضيع مع كل تشغيل جديد (Actions أو إعادة
        # تشغيل Streamlit)، والقاعدة هي اللي بتفضل. التسجيل فيها مايتعلقش بنجاح
        # كتابة الملف، وفشله بقى ظاهر في اللوج (error) بدل تحذير بيتوه - الفشل
        # الصامت ده هو اللي خلّى التنبيه يتعاد لكل عميل كل تشغيل من غير ما حد يشوف.
        recorded = self._db_mark(alert_hash)
        if recorded is False:
            logger.error(
                "التنبيه ماحصلش تسجيله في القاعدة (alert_hash=%s): هيتعاد إرساله",
                alert_hash,
            )
        # كتابة متزامنة بسيطة (لا تنتظر هنا)
        try:
            self._save_cache_atomic()
        except Exception as e:
            logger.error(f"خطأ أثناء وسم التنبيه كمرسَل: {e}")


# ---------------------------
# توليد رسالة تليجرام (HTML-escaped)
# ---------------------------
def _auction_date(alert: Dict[str, Any]) -> str:
    """The auction's own date, DD/MM/YYYY, from the session the alert is about.

    Not the run date: an alert stays live until a newer session is posted for its
    tenor, so the day it is sent can be days after the auction it reports.
    """
    raw = str(alert.get("latest_date") or "").strip()
    try:
        return datetime.strptime(raw[:10], "%Y-%m-%d").strftime("%d/%m/%Y")
    except (ValueError, TypeError):
        return raw


def _generate_telegram_message(alert: Dict[str, Any]) -> str:
    emoji = "📈" if str(alert.get("direction") or "").strip() == "زيادة" else "📉"
    tenor = escape(str(alert.get("tenor") or ""))
    try:
        latest = float(alert.get("latest_yield") or 0.0)
    except (ValueError, TypeError):
        latest = 0.0
    try:
        prev = float(alert.get("previous_yield") or 0.0)
    except (ValueError, TypeError):
        prev = 0.0
    direction = escape(str(alert.get("direction") or ""))
    try:
        change = abs(float(alert.get("change_percent") or 0.0))
    except (ValueError, TypeError):
        change = 0.0

    auction = _auction_date(alert)
    auction_line = f"<b>عطاء:</b> {escape(auction)}\n" if auction else ""

    return (
        f"{emoji} <b>تنبيه تغيير العائد</b>\n\n"
        f"<b>الأجل:</b> {tenor} يوم\n"
        f"{auction_line}"
        f"<b>العائد الحالي:</b> {latest:.3f}% | <b>السابق:</b> {prev:.3f}%\n"
        f"<b>{direction}:</b> {change:.3f}%"
    )


def _market_notification_text(alert: Dict[str, Any]) -> str:
    """سطر مركز التنبيهات لتنبيه السوق: أرقام السوق العامة، من غير أي مبلغ حساب."""
    tenor = str(alert.get("tenor") or "")
    direction = str(alert.get("direction") or "").strip()
    try:
        latest = float(alert.get("latest_yield") or 0.0)
    except (ValueError, TypeError):
        latest = 0.0
    try:
        change = abs(float(alert.get("change_percent") or 0.0))
    except (ValueError, TypeError):
        change = 0.0
    parts = [f"أجل {tenor} يوم", f"العائد {latest:.3f}%"]
    if direction:
        parts.append(f"{direction} {change:.3f}%")
    return " · ".join(parts)


# ---------------------------
# إرسال تنبيه تليجرام (مزامن) — يمكن استدعاؤه عبر asyncio.to_thread
# ---------------------------
def _market_alerts_on() -> bool:
    """تفضيل صاحب الحساب (sql/022): تنبيهات العائد المشتركة ممكن تكون مقفولة من التطبيق.

    الاستعلام مكتوب هنا مش مستورد من وحدة الدفتر بقصد: السحب مستقل عنها، وفيه
    اختبار بيمنع استيرادها في الملف ده. القاعدة نفسها: صاحب الدفتر هو حساب الأدمن
    (نفس قاعدة trigger tbill_default_account).

    أي فشل في القراءة معناه "مفعّل": تنبيه عن فلوسه أهم من منعه بسبب قراءة فاشلة.
    """
    engine = _ALARM_ENGINE
    if engine is None:
        return True
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    "SELECT a.notify_market FROM accounts a "
                    "WHERE a.is_admin ORDER BY a.created_at, a.id LIMIT 1"
                )
            ).fetchone()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"تعذر فحص تفضيل تنبيهات العائد ({type(e).__name__}): هنبعت")
        return True
    return True if row is None else bool(row[0])


def _send_telegram_alert_sync(alert: Dict[str, Any], recipient=None) -> bool:
    # القرار قبل أي شغل: مفيش رسالة ومفيش علامة "اتبعت" لو التنبيه مقفول.
    if recipient is not None and not recipient.notify_market:
        logger.info("تنبيهات العائد مقفولة عند حساب: مفيش إرسال")
        return False
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    if recipient is None:
        # المسار القديم: محادثة واحدة وتفضيل صاحب البرنامج من القاعدة.
        if not _market_alerts_on():
            logger.info("تنبيهات العائد مقفولة من إعدادات الحساب: مفيش إرسال")
            return False
        chat_id = os.environ.get("TELEGRAM_CHAT_ID")
    else:
        chat_id = recipient.chat_id
    if not token or not chat_id:
        logger.error(
            "إعدادات تليجرام (TELEGRAM_BOT_TOKEN أو TELEGRAM_CHAT_ID) غير موجودة."
        )
        return False

    message = _generate_telegram_message(alert)
    if _telegram_post(token, chat_id, message):
        logger.info(f"✅ تم إرسال تنبيه تليجرام بنجاح للأجل: {alert.get('tenor')}")
        return True
    return False


def _telegram_post(token: str, chat_id: str, text_html: str) -> bool:
    """إرسال واحد لتليجرام. نص خطأ الشبكة فيه الرابط (وفيه التوكن)، فبنسجّل نوع الخطأ بس."""
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    payload = {"chat_id": chat_id, "text": text_html, "parse_mode": "HTML"}
    try:
        response = HTTP_SESSION.post(url, json=payload, timeout=10)
        if response.ok:
            return True
        logger.error(
            f"❌ فشل إرسال تنبيه تليجرام: {response.status_code} - {response.text}"
        )
        return False
    except requests.RequestException as e:
        logger.error(f"❌ خطأ في الاتصال بتليجرام: {type(e).__name__}")
        return False


# حد الإرسال لتنبيهات الأعطال: مرة واحدة في اليوم (بتوقيت القاهرة) لكل نوع.
# العلامة صف واحد ثابت لكل نوع في sent_alerts (بيتحدّث بتاريخ اليوم، مش بيتزود)، وبتتسجل بعد نجاح الإرسال بس.
_ALARM_ENGINE = None
_ALARM_ICONS = {"warning": "⚠️", "critical": "🚨"}


def _alarm_last_day(engine, key: str) -> Optional[str]:
    if engine is None:
        return None
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text("SELECT sent_at FROM sent_alerts WHERE alert_hash = :h"),
                {"h": key},
            ).fetchone()
        return row[0] if row else None
    except Exception as e:  # noqa: BLE001
        # قرار مقصود (fail-open): لو القاعدة واقعة ومقدرناش نقرا العلامة، نرجّع None فيتبعت التنبيه.
        # الأسوأ هنا إن تنبيه عطل حقيقي يتبلع؛ أقصى ضرر تكرار بعدد مرات تشغيل الـ workflow في اليوم.
        logger.warning(f"تعذر قراءة علامة التنبيه ({type(e).__name__})")
        return None


def _alarm_mark_day(engine, key: str, day: str) -> None:
    if engine is None:
        return
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO sent_alerts (alert_hash, sent_at) VALUES (:h, :t) "
                    "ON CONFLICT (alert_hash) DO UPDATE SET sent_at = EXCLUDED.sent_at"
                ),
                {"h": key, "t": day},
            )
    except Exception as e:  # noqa: BLE001
        logger.warning(f"تعذر حفظ علامة التنبيه ({type(e).__name__})")


def claim_alert_key(key: str) -> bool:
    """مطالبة واحدة لكل مفتاح: True لو احنا اللي سجلناه، False لو حد سبقنا.

    INSERT ... ON CONFLICT DO NOTHING على مفتاح أساسي: لو تشغيلتين اشتغلوا في نفس
    اللحظة (كرون جيت هب والجدولة الخارجية)، واحد بس بيرجع صف والباقي بيطلع فاضي.
    """
    engine = _ALARM_ENGINE
    if engine is None:
        return True  # من غير قاعدة مفيش مطالبة ممكنة
    try:
        with engine.begin() as conn:
            result = conn.execute(
                text(
                    "INSERT INTO sent_alerts (alert_hash, sent_at) VALUES (:h, :t) "
                    "ON CONFLICT (alert_hash) DO NOTHING"
                ),
                {"h": "claim|" + key, "t": cairo_now().isoformat()},
            )
            return bool(result.rowcount)
    except Exception as e:  # noqa: BLE001
        # fail-open: تنبيه مرة زيادة أهون من تنبيه ضايع
        logger.warning(f"تعذر المطالبة بمفتاح التنبيه ({type(e).__name__})")
        return True


def _stored_session_dates(stored_sessions) -> List[date]:
    """تواريخ الجلسات المخزنة كـ date. اللي مش مقروء بيتجاهل (مش بيرمي)."""
    dates = []
    for value in stored_sessions or []:
        try:
            dates.append(datetime.strptime(str(value).strip(), "%d/%m/%Y").date())
        except Exception:  # noqa: BLE001
            continue
    return dates


def missed_auction_deadline_passed(now=None) -> bool:
    """هل عدّينا 06:00 القاهرة من يوم العطاء اللي فات؟

    الموعد بيتحسب من الساعة في الكود، مش من خانة cron: جدول جيت هب بيتأخر أو
    بيسقط، فأي تشغيلة بعد الموعد بتاخد الفحص، واللي يشتغل الأول بياخد التنبيه.
    """
    now = now or cairo_now()
    auction_day = last_passed_auction_day(now.date())
    deadline = datetime.combine(
        auction_day + timedelta(days=1), time(6, 0), tzinfo=now.tzinfo
    )
    return now >= deadline


def missed_auction_alert(stored_sessions, now=None) -> Optional[str]:
    """تاريخ العطاء الفايت من غير نتيجة، أو None لو مفيش تنبيه.

    نفس قاعدة الشريط في ui/strips.py: التنبيه لما أحدث جلسة مخزنة أقدم من آخر
    يوم عطاء عدّى، مش لما التاريخين متطابقين. المفتاح لكل يوم عطاء (مش لكل يوم)
    فموقع واقف أسبوع بيبعت رسالة لكل عطاء فايت، مش رسالة كل يوم.
    """
    now = now or cairo_now()
    if not missed_auction_deadline_passed(now):
        return None
    auction_day = last_passed_auction_day(now.date())
    stored = _stored_session_dates(stored_sessions)
    if stored and max(stored) >= auction_day:
        return None
    return auction_day.strftime("%d/%m/%Y")


def _telegram_alarm(kind: str, text: str, severity: str = "critical") -> bool:
    """تنبيه عطل على تليجرام: مرة في اليوم لكل kind، ومبيرميش استثناء أبدًا."""
    try:
        token = os.environ.get("TELEGRAM_BOT_TOKEN")
        chat_id = os.environ.get("TELEGRAM_CHAT_ID")
        if not token or not chat_id:
            return False
        manager = AlertManager(engine=_ALARM_ENGINE)
        today = cairo_now().date().isoformat()
        # صف ثابت لكل نوع (بيتحدّث، مابيتزودش): الحجم محدود بعدد الأنواع مهما طال الزمن
        key = hashlib.md5(f"alarm|{kind}".encode("utf-8")).hexdigest()
        if manager.cache.get("alarms", {}).get(kind) == today:
            return False
        if _alarm_last_day(_ALARM_ENGINE, key) == today:
            return False
        icon = _ALARM_ICONS.get(severity, "⚠️")
        if not _telegram_post(token, chat_id, f"{icon} {escape(text)}"):
            return False
        manager.cache.setdefault("alarms", {})[kind] = today
        _alarm_mark_day(_ALARM_ENGINE, key, today)
        manager._save_cache_atomic()
        return True
    except Exception as e:  # noqa: BLE001
        logger.error(f"❌ تعذر إرسال تنبيه العطل على تليجرام: {type(e).__name__}")
        return False


# ---------------------------
# إرسال تنبيهات عامة (Sentry, Slack, Email placeholder)
# ---------------------------
def _send_alert(
    message: str,
    severity: str = "info",
    kind: Optional[str] = None,
    telegram_text: Optional[str] = None,
):
    """إرسال التنبيهات عبر Sentry و Slack، وعلى تليجرام لو اتحدد kind (مرة في اليوم لكل kind)."""
    if kind and severity in ("warning", "critical"):
        _telegram_alarm(kind, telegram_text or message, severity)
    # Sentry
    if SENTRY_AVAILABLE and os.environ.get("SENTRY_DSN"):
        try:
            sentry_sdk.capture_message(message, level=severity)
        except Exception as e:
            logger.error(f"خطأ في إرسال Sentry: {e}", exc_info=True)

    # Slack webhook (synchronous, استخدم session)
    slack_webhook = os.environ.get("SLACK_WEBHOOK_URL")
    if slack_webhook:
        try:
            color = (
                "#36a64f"
                if severity == "info"
                else ("#FFCC00" if severity == "warning" else "#FF0000")
            )
            payload = {
                "attachments": [
                    {
                        "color": color,
                        "title": "تحديث بيانات سندات الخزانة",
                        "text": message,
                        "footer": "نظام تحديث البيانات التلقائي",
                        "ts": int(datetime.now().timestamp()),
                    }
                ]
            }
            resp = HTTP_SESSION.post(slack_webhook, json=payload, timeout=10)
            if resp.status_code != 200:
                logger.error(f"فشل إرسال تنبيه Slack: {resp.status_code} - {resp.text}")
        except Exception as e:
            logger.error(f"فشل إرسال تنبيه Slack: {e}", exc_info=True)


# ---------------------------
# عداد الفشل المستمر (يبقى محفوظًا بين تشغيلات GitHub Actions)
# ---------------------------
UPDATE_STATE_FILE = PROJECT_DIR / "update_state.json"


class FailureTracker:
    """
    عداد الفشل المتتالي، محفوظ في قاعدة البيانات (جدول update_state) مع بديل ملف
    JSON ثم الذاكرة كآخر حل. العداد القديم كان في الذاكرة فقط فيتصفّر مع كل تشغيل
    جديد على GitHub Actions، فكان تنبيه «فشل متتالي» مستحيل التحقق. نفس نمط
    sent_alerts: القاعدة هي المصدر الدائم.
    """

    KEY = "consecutive_failures"

    def __init__(self, engine=None, state_file: Path = UPDATE_STATE_FILE):
        self.engine = engine
        self.state_file = state_file
        self._memory_count = 0
        self._init_db_table()

    def _init_db_table(self):
        """فحص جدول حالة التحديث. الإنشاء ملك الترحيلات، مش وقت التشغيل.

        الجدول ده عنده بديل موثّق (JSON ثم الذاكرة)، فلو ناقص بنكمّل بالبديل مع
        تحذير بيقول ينفّذ أنهي ملف، بدل ما نوقف السحب كله.
        """
        if self.engine is None:
            return
        try:
            db_access.require_schema(
                self.engine,
                "update_state",
                ("state_key", "state_value"),
                migration="scripts/sql/python_side_tables.sql",
            )
        except db_access.SchemaMissing as e:
            logger.warning(f"{e} عداد الفشل هيتحفظ في الملف المحلي بس.")
            self.engine = None
        except Exception as e:  # noqa: BLE001
            logger.warning(f"تعذر قراءة جدول حالة التحديث ({type(e).__name__})")
            self.engine = None

    def _db_get(self) -> Optional[int]:
        if self.engine is None:
            return None
        try:
            with self.engine.connect() as conn:
                row = conn.execute(
                    text("SELECT state_value FROM update_state WHERE state_key = :k"),
                    {"k": self.KEY},
                ).fetchone()
            return int(row[0]) if row else 0
        except Exception as e:
            logger.warning(f"تعذر قراءة عداد الفشل من القاعدة ({e})")
            return None

    def _db_set(self, value: int) -> bool:
        if self.engine is None:
            return False
        try:
            with self.engine.begin() as conn:
                conn.execute(
                    text(
                        "INSERT INTO update_state (state_key, state_value, updated_at) "
                        "VALUES (:k, :v, :t) "
                        "ON CONFLICT (state_key) DO UPDATE SET "
                        "state_value = :v, updated_at = :t"
                    ),
                    {"k": self.KEY, "v": str(value), "t": datetime.now().isoformat()},
                )
            return True
        except Exception as e:
            logger.warning(f"تعذر حفظ عداد الفشل في القاعدة ({e})")
            return False

    def _file_get(self) -> int:
        try:
            if self.state_file.exists():
                with self.state_file.open("r", encoding="utf-8") as f:
                    return int(json.load(f).get(self.KEY, 0))
        except Exception as e:
            logger.warning(f"تعذر قراءة ملف حالة التحديث ({e})")
        return 0

    def _file_set(self, value: int):
        try:
            tmp = self.state_file.with_suffix(".tmp")
            with tmp.open("w", encoding="utf-8") as f:
                json.dump(
                    {self.KEY: value, "updated_at": datetime.now().isoformat()},
                    f,
                    ensure_ascii=False,
                )
            tmp.replace(self.state_file)
        except Exception as e:
            logger.warning(f"تعذر حفظ ملف حالة التحديث ({e})")

    def get_count(self) -> int:
        db_val = self._db_get()
        if db_val is not None:
            return db_val
        file_val = self._file_get()
        return file_val if file_val > 0 else self._memory_count

    def _set_count(self, value: int):
        self._memory_count = value
        if not self._db_set(value):
            self._file_set(value)

    def increment(self) -> int:
        count = self.get_count() + 1
        self._set_count(count)
        return count

    def reset(self):
        self._set_count(0)


_FAILURE_TRACKER: Optional[FailureTracker] = None


def _get_failure_tracker() -> FailureTracker:
    global _FAILURE_TRACKER
    if _FAILURE_TRACKER is None:
        _FAILURE_TRACKER = FailureTracker()
    return _FAILURE_TRACKER


def _init_failure_tracker(engine=None) -> FailureTracker:
    """يربط العداد بمحرك قاعدة البيانات بعد تهيئة الخدمات."""
    global _FAILURE_TRACKER, _ALARM_ENGINE
    _ALARM_ENGINE = engine
    _FAILURE_TRACKER = FailureTracker(engine=engine)
    return _FAILURE_TRACKER


def _consecutive_failures_alert(count: int):
    """تنبيه حرج عند بلوغ الحد، ثم تذكير كل _MAX_FAILURES فشل إضافي."""
    if count >= _MAX_FAILURES and count % _MAX_FAILURES == 0:
        _send_alert(
            f"فشل التحديث {count} مرة متتالية - تحقق من سكرابر البنك المركزي أو خطوط الاتصال",
            severity="critical",
            kind="failure_streak",
        )


# ---------------------------
# عداد الأخطاء
# ---------------------------
def _increment_failure_count() -> int:
    count = _get_failure_tracker().increment()
    logger.warning(
        f"⚠️ فشل في جلب البيانات (المحاولة {count}/{_MAX_FAILURES} متتالية، محفوظة بين التشغيلات)"
    )
    return count


def _reset_failure_count():
    _get_failure_tracker().reset()
    logger.info("🔄 تم إعادة تعيين عداد الفشل بعد التحديث الناجح")


# ---------------------------
# حساب وقت التحديث التالي (منقح)
# ---------------------------
def _next_business_date(start_date: date) -> date:
    """أول يوم عمل من start_date وطالع. العطلة هنا الجمعة والسبت (weekday 4 و5)."""
    candidate = start_date
    while candidate.weekday() in [4, 5]:
        candidate += timedelta(days=1)
    return candidate


def calculate_next_update_time() -> datetime:
    """حساب وقت التحديث التالي — نسخة مُصححة وأكثر ثباتًا"""
    now = cairo_now()
    today = now.date()

    # إذا اليوم ليس يوم عمل (Fri/Sat) فارجع أول يوم عمل لاحق في الساعة 09:00
    if today.weekday() in [4, 5]:
        next_bd = _next_business_date(today + timedelta(days=1))
        return datetime.combine(next_bd, time(9, 0))

    market_open = time(9, 0)
    market_close = time(15, 0)

    if now.time() < market_open:
        return datetime.combine(today, market_open)
    elif now.time() >= market_close:
        # حدد أول يوم عمل التالي
        next_day = today + timedelta(days=1)
        next_bd = _next_business_date(next_day)
        return datetime.combine(next_bd, market_open)

    # خلال ساعات السوق
    try:
        # اختيار أول مدير قاعدة بيانات متوفر للتحقق
        db_adapter = DB_MANAGERS.get("primary") or DB_MANAGERS.get("fallback")
        if (
            db_adapter
            and CUSTOM_MODULES_AVAILABLE
            and hasattr(db_adapter, "get_latest_session_date")
        ):
            latest_date = db_adapter.get_latest_session_date()
            if latest_date:
                # افترض latest_date في شكل "DD/MM/YYYY"
                try:
                    latest_dt = datetime.strptime(latest_date, "%d/%m/%Y")
                    if latest_dt.date() == today:
                        if hasattr(db_adapter, "get_daily_update_count"):
                            update_count = db_adapter.get_daily_update_count()
                            base_interval = 60
                            interval = max(15, base_interval - (update_count * 10))
                            return now + timedelta(minutes=interval)
                        else:
                            return now + timedelta(minutes=30)
                    else:
                        return now
                except Exception:
                    # لو فشل التحويل نرجع بعد 30 دقيقة
                    return now + timedelta(minutes=30)
            else:
                return now + timedelta(minutes=30)
    except Exception as e:
        logger.error(f"خطأ في حساب وقت التحديث التالي (DB): {e}", exc_info=True)
        return now + timedelta(minutes=30)

    return now + timedelta(minutes=30)


# ---------------------------
# دالة جلب وتحديث البيانات (آمنة)
# ---------------------------
async def safe_fetch_and_update(
    scraper_adapter, db_adapter, force_refresh: bool = False
):
    """
    دالة async لجلب وتحديث البيانات مع timeout ومعالجة الأخطاء.
    تفترض أن fetch_and_update_data_async موجود ومعمول بشكل async.
    """
    if fetch_and_update_data_async is None:
        raise RuntimeError(
            "fetch_and_update_data_async غير متوفر — تأكد من وجود cbe_scraper.py"
        )

    try:
        result = await asyncio.wait_for(
            fetch_and_update_data_async(
                data_source=scraper_adapter,
                data_store=db_adapter,
                status_callback=lambda msg: logger.info(f"📌 {msg}"),
                force_refresh=force_refresh,
            ),
            timeout=180.0,
        )
        return result
    except asyncio.TimeoutError:
        raise asyncio.TimeoutError(
            "تجاوز الوقت المسموح لجلب البيانات (3 دقائق)"
        ) from None
    except Exception as e:
        logger.error(f"خطأ في جلب البيانات: {e}", exc_info=True)
        raise


# ---------------------------
# التحقق من متغيرات البيئة (مرن)
# ---------------------------
def _check_required_env_vars():
    """
    لا نفرض POSTGRES_URI: من غير Postgres بنكتب في نسخة SQLite المحلية.
    إن وُجد SENTRY_DSN فمن المستحسن وضع SENTRY_ENVIRONMENT لكن لا نجبر عليه.
    """
    sentry_dsn = os.environ.get("SENTRY_DSN")
    if sentry_dsn and not os.environ.get("SENTRY_ENVIRONMENT"):
        logger.warning(
            "SENTRY_DSN موجود لكن SENTRY_ENVIRONMENT غير محدد — سيتم استخدام 'production' افتراضيًا."
        )


# ---------------------------
# تهيئة الخدمات (Sentry + DB adapter)
# ---------------------------
def _initialize_services() -> List[Any]:
    """
    تهيئة مديري قواعد البيانات.
    - PostgreSQL هو الكاتب الوحيد لما يكون POSTGRES_URI مضبوطًا.
    - من غيره (تشغيل محلي بلا قاعدة) بنكتب في نسخة SQLite المحلية.
    - فشل PostgreSQL مع وجود POSTGRES_URI مابيرجعش لـSQLite: بيرفع استثناء
      فالتشغيلة تبقى حمرا بدل ما تنجح وبياناتها في ملف محلي.
    - يُرجع قائمة بالمديرين الذين تم تهيئتهم بنجاح.
    """
    # Sentry
    sentry_dsn = os.environ.get("SENTRY_DSN")
    sentry_env = os.environ.get("SENTRY_ENVIRONMENT", "production")
    if sentry_dsn and SENTRY_AVAILABLE:
        try:
            sentry_sdk.init(
                dsn=sentry_dsn,
                traces_sample_rate=1.0,
                environment=sentry_env,
                # نفس سبب app.py: المسح التلقائي بيسقط init بأي ImportError جوه تكامله
                auto_enabling_integrations=False,
            )
            logger.info("✅ تم تهيئة Sentry بنجاح")
        except Exception as e:
            logger.error(f"❌ فشل تهيئة Sentry: {e}", exc_info=True)

    adapters = []

    # محاولة تهيئة PostgreSQL كقاعدة بيانات رئيسية
    if os.environ.get("POSTGRES_URI") and PostgresDBManager is not None:
        try:
            postgres_adapter = PostgresDBManager()
            adapters.append(postgres_adapter)
            logger.info("📊 استخدام قاعدة البيانات PostgreSQL (رئيسي)")
        except Exception as e:
            logger.warning(f"❌ فشل تهيئة PostgreSQL: {e}", exc_info=True)

    # نسخة SQLite المحلية بتُستخدم بس لما مفيش Postgres مضبوط أصلًا (تشغيل
    # محلي). لما POSTGRES_URI موجود، الملف اللي في المستودع بيتكتب من وظيفة
    # sqlite-sync وحدها، ومفيش كاتب تاني له في نفس التشغيلة.
    if SQLiteDBManager is not None and not os.environ.get("POSTGRES_URI"):
        try:
            sqlite_adapter = SQLiteDBManager()
            adapters.append(sqlite_adapter)
            logger.info(
                "📊 استخدام قاعدة البيانات SQLite المحلية (مفيش PostgreSQL مضبوط)"
            )
        except Exception as e:
            logger.error(f"❌ فشل تهيئة SQLiteDBManager: {e}", exc_info=True)

    if not adapters:
        raise RuntimeError("لا يمكن العثور على مدير قاعدة بيانات مناسب")

    # قم بتعيين المديرين في القاموس العام للوصول إليها في calculate_next_update_time
    DB_MANAGERS["primary"] = (
        adapters[0] if adapters and isinstance(adapters[0], PostgresDBManager) else None
    )
    DB_MANAGERS["fallback"] = (
        adapters[0]
        if adapters
        and isinstance(adapters[0], SQLiteDBManager)
        and not DB_MANAGERS["primary"]
        else (adapters[1] if len(adapters) > 1 else None)
    )

    return adapters


# ---------------------------
# معالجة نتيجة التحديث (blocking) — سننفذها في thread لتجنب حجب الـ event loop
# ---------------------------
# نتيجة التشغيل للواجهة: new_data (اتحفظ جديد) | no_new_data (مفيش جديد) | failed.
# بتتطبع في آخر سطر من الـ stdout كـ "BC_RESULT: ..." وupdate_runner بيقراها عشان لون الزر.
RESULT_MARKER = "BC_RESULT"
LAST_RESULT = "failed"
# سطر واحد بيتطبع في آخر التشغيل عشان يظهر في سجل لوحة الأدمن (اللوج العادي بيروح stderr والسجل بيعرض stdout بس)
ALERT_SUMMARY = "لم يتم فحص التنبيهات"


def _post_alarm_text(text: str) -> bool:
    """إرسال نص تنبيه واحد. مبيرميش استثناء ومابيطبعش أي سر."""
    token = os.environ.get("TELEGRAM_BOT_TOKEN")
    chat_id = os.environ.get("TELEGRAM_CHAT_ID")
    if not token or not chat_id:
        return False
    try:
        return bool(_telegram_post(token, chat_id, f"⚠️ {escape(text)}"))
    except Exception as e:  # noqa: BLE001
        logger.warning(f"تعذر إرسال التنبيه ({type(e).__name__})")
        return False


def _handle_layout_changed(reason: str) -> None:
    """شكل صفحة النتائج اتغير: تنبيه واحد في اليوم، والتشغيلة تفضل خضرا.

    حمرا كانت هتضرب dead-man switch كفشل وتضاعف الضوضاء لنفس العطل الواحد.
    """
    logger.error(f"شكل صفحة النتائج اتغير: {reason}")
    key = f"layout_changed:{cairo_now().date().isoformat()}"
    if not claim_alert_key(key):
        return
    _post_alarm_text(
        "صفحة نتائج البنك المركزي تحتوي محتوى في موضع النتائج لكنه غير مقروء. "
        f"السبب: {reason}"
    )


def _check_missed_auction(db_adapter) -> None:
    """عطاء فات من غير نتيجة: تنبيه واحد لكل يوم عطاء، مش لكل يوم."""
    try:
        latest = db_adapter.get_latest_session_date()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"تعذر قراءة آخر جلسة لفحص العطاء الفايت ({type(e).__name__})")
        return
    if not latest:
        # قاعدة فاضية: مسار «لا توجد بيانات بعد» بيغطيها، ومفيش عطاء ناقص نسميه
        return
    auction_date = missed_auction_alert([latest])
    if not auction_date:
        return
    if not claim_alert_key(f"missed_auction:{auction_date}"):
        return
    _post_alarm_text(
        f"عطاء يوم {auction_date} انقضى دون حفظ نتيجته. "
        f"آخر جلسة محفوظة: {latest or 'لا يوجد'}."
    )


def _process_update_result_blocking(updated: Optional[bool], db_adapter):
    """
    معالجة نتائج التحديث — دالة متزامنة لأنها تتصل بقاعدة البيانات وتستخدم requests.
    عند الاستخدام داخل الكود async يجب استدعاؤها عبر asyncio.to_thread(...)
    """
    global LAST_RESULT
    if isinstance(updated, dict):
        state = str(updated.get("state") or "")
        reason = str(updated.get("reason") or "")
        if state == "LAYOUT_CHANGED":
            LAST_RESULT = "layout_changed"
            _handle_layout_changed(reason)
            return
        updated = False  # NOT_PUBLISHED: عادي، بنسكت ونستنى التشغيلة اللي بعدها
    LAST_RESULT = {True: "new_data", False: "no_new_data"}.get(updated, "failed")
    try:
        if updated is False:
            latest_date = db_adapter.get_latest_session_date()
            gaps = db_adapter.detect_data_gaps()
            _check_missed_auction(db_adapter)
            if latest_date:
                try:
                    last_date = datetime.strptime(latest_date, "%d/%m/%Y")
                except Exception:
                    # القيمة الخام مرة واحدة، عشان اللي يقرا اللوج يعرف إيه اللي اتخزن
                    logger.warning(
                        "تعذر قراءة تاريخ آخر جلسة (القيمة المخزنة: %r) — "
                        "الحسابات المتعلقة بالزمن متجاهلة في التشغيلة دي.",
                        latest_date,
                    )
                    last_date = None

                days_since_update = (
                    (cairo_now() - last_date).days if last_date else None
                )
                gap_status = ""

                if gaps:
                    total_missing = sum(gap.get("gap_length", 0) for gap in gaps)
                    gap_status = (
                        f" | فجوات: {len(gaps)} فجوة، {total_missing} يوم مفقود"
                    )

                if last_date is None:
                    # تاريخ مش مقروء = عطل قراءة، مش سوق قديم: من غير عدد أيام
                    # ومن غير تنبيه «بيانات قديمة» عشان التنبيه يفضل معناه واضح.
                    status, log_level = "تعذر قراءة تاريخ آخر جلسة", logging.WARNING
                elif days_since_update == 0:
                    status, log_level = "محدث اليوم", logging.INFO
                elif days_since_update is not None and days_since_update <= 7:
                    status, log_level = (
                        f"محدث قبل {days_since_update} يوم",
                        logging.INFO,
                    )
                elif days_since_update is not None and days_since_update <= 10:
                    status, log_level = (
                        f"تحديث قديم (قبل {days_since_update} يوم)",
                        logging.WARNING,
                    )
                else:
                    status, log_level = (
                        f"تحديث متأخر ({days_since_update} يوم)",
                        logging.ERROR,
                    )

                logger.log(
                    log_level,
                    f"ℹ️ البيانات {status}{gap_status} | أحدث تاريخ: {latest_date}",
                )

                if (
                    last_date is not None
                    and log_level >= logging.WARNING
                    and cairo_now().weekday() in [3, 6]  # الخميس والأحد فقط
                ):
                    _send_alert(
                        f"تحديث متأخر: البيانات محدثة حتى {latest_date} (مر {days_since_update} يوم دون تحديث){gap_status}",
                        severity=(
                            "warning" if log_level == logging.WARNING else "critical"
                        ),
                        kind="stale_data",
                    )
            else:
                logger.warning("⚠️ لا توجد بيانات في قاعدة البيانات بعد")
                _send_alert(
                    "لا توجد بيانات في قاعدة البيانات بعد",
                    severity="warning",
                    kind="no_data",
                )

            # استدعاء دالة فحص التنبيهات دائمًا
            _check_and_send_telegram_alerts_blocking(db_adapter)

        elif updated is True:
            logger.info("✅ تم تحديث البيانات بنجاح.")
            _reset_failure_count()
            next_update = calculate_next_update_time()
            logger.info(
                f"⏰ سيتم التحديث التالي في: {next_update.strftime('%Y-%m-%d %H:%M')}"
            )
            # فحص وإرسال تنبيهات تليجرام (قد يكون blocking لذا يجب تشغيله داخل thread)
            _check_and_send_telegram_alerts_blocking(db_adapter)

        elif updated is None:
            logger.error("❌ فشل في تحديث البيانات - خطأ غير متوقع")
            _send_alert(
                "فشل غير متوقع في تحديث البيانات",
                severity="critical",
                kind="unexpected",
            )
        else:
            logger.info("ℹ️ لا توجد بيانات جديدة للتحديث.")
            _check_and_send_telegram_alerts_blocking(db_adapter)
    except Exception as e:
        logger.error(f"❌ خطأ أثناء معالجة نتيجة التحديث: {e}", exc_info=True)


# ---------------------------
# فحص وإرسال تنبيهات تليجرام (blocking) — تستدعى داخل thread
# ---------------------------
def _check_and_send_telegram_alerts_blocking(db_adapter):
    global ALERT_SUMMARY
    if not alerts_enabled():
        logger.info("🚫 تم تعطيل إرسال تنبيهات تليجرام عبر متغيرات البيئة.")
        ALERT_SUMMARY = "التنبيهات معطلة (ALERTS_ENABLED)"
        return

    logger.info("ℹ️ بدء فحص تغييرات العائد لإرسال تنبيهات تليجرام...")
    try:
        manager = AlertManager(engine=getattr(db_adapter, "engine", None))
        threshold = float(os.environ.get("ALERTS_THRESHOLD", "0.5"))

        # استخدام db_adapter الذي تم تمريره
        alerts = db_adapter.check_yield_changes(threshold_percent=threshold)

        if not alerts:
            ALERT_SUMMARY = f"لا توجد تغييرات تتخطى الحد ({threshold:g})"
            logger.info("👍 لا توجد تغييرات كبيرة في العائد تستدعي إرسال تنبيه.")
            return

        # المستلمون: كل حساب عنده محادثة ومفعّل تنبيهات العائد، باستعلام واحد.
        # لو مفيش ولا واحد (أو جدول accounts مش موجود) بترجع المحادثة القديمة،
        # فسلوك صاحب البرنامج مايتغيرش.
        people = [
            p
            for p in alert_fanout.recipients(getattr(db_adapter, "engine", None))
            if p.notify_market
        ]
        if not people:
            logger.info("ℹ️ مفيش حساب مفعّل عنده محادثة تيليجرام: مفيش إرسال.")
            ALERT_SUMMARY = "مفيش مستلم لتنبيهات العائد"
            return

        logger.info(f"🔔 يوجد {len(alerts)} تغيير، {len(people)} مستلم...")
        success_count = 0
        # اللي وصله قبل كده بيتحسب لوحده: من غير العد ده كان السطر بيقول
        # «اتبعت 3 من 10» في تشغيل وصّل 7 قبل كده، والرقم ده كان بيوهم بالفشل.
        skipped_count = 0
        for alert in alerts:
            for person in people:
                # التكرار بيتحسب لكل حساب: اللي وصله مايوصلهوش تاني، واللي فشل
                # إرساله مايتعلمش "اتبعت" فيتعاد في التشغيل الجاي.
                if manager.is_duplicate(alert, person):
                    skipped_count += 1
                    continue
                # The centre's row after the duplicate check, not before it: an
                # alert already recorded was written once, and writing it again
                # here is how four rows dated 30/12/2026 ended up carrying the 24
                # and 27 December yields. The row is stamped with the session it
                # reports, not with this run.
                alert_fanout.write_notification(
                    getattr(db_adapter, "engine", None),
                    person,
                    category="market",
                    title="تغيّر في عائد السوق",
                    subtitle=_market_notification_text(alert),
                    key=manager.alert_key(alert, person),
                    created_at=str(alert.get("latest_date") or "") or None,
                )
                if _send_telegram_alert_sync(alert, person):
                    manager.mark_sent(alert, person)
                    success_count += 1
                else:
                    logger.warning(
                        "تعذر إرسال تنبيه عائد لحساب واحد: هيتعاد في التشغيل الجاي"
                    )
        total_count = len(alerts) * len(people)
        logger.info(
            f"🚀 تم إرسال {success_count} رسالة تنبيه بنجاح"
            f" ({skipped_count} كانوا اتبعتوا قبل كده)."
        )
        ALERT_SUMMARY = f"اتبعت {success_count} من {total_count} رسالة"
        if skipped_count:
            ALERT_SUMMARY += f" ({skipped_count} كانوا اتبعتوا قبل كده)"
    except Exception as e:
        logger.error(f"❌ فشل إرسال تنبيهات التليجرام تلقائيًا: {e}", exc_info=True)
        ALERT_SUMMARY = "فشل فحص التنبيهات (التفاصيل في اللوج)"


# ---------------------------
# الدالة الرئيسية (async)
# ---------------------------
class _RunScopedScraper:
    """
    يغلّف الـ scraper عشان الجلب الحي يحصل مرة واحدة في التشغيلة الواحدة.
    قبل كده كل قاعدة بيانات (PostgreSQL ثم SQLite) كانت بتشغّل متصفح وتجلب الصفحة من أول وجديد،
    فالتحديث كان بياخد ضعف الوقت. دلوقتي القاعدة التانية بتاخد نفس البيانات اللي اتجلبت.
    """

    def __init__(self, inner):
        self._inner = inner
        self._latest = None

    async def get_latest_yields_async(self, force_refresh: bool = False):
        if self._latest is not None:
            return self._latest.copy()
        data = await self._inner.get_latest_yields_async(force_refresh=force_refresh)
        if data is not None and not data.empty:
            self._latest = data.copy()
        return data

    def __getattr__(self, name):
        return getattr(self._inner, name)


async def main(force_refresh: bool):
    """الدالة الرئيسية للتحديث (async)"""
    # ملاحظة: cbe_scraper بيثبّت متصفح Playwright مرة واحدة أول ما يحتاجه،
    # مش مع كل تحديث.
    if not CUSTOM_MODULES_AVAILABLE:
        logger.error(
            f"❌ لا يمكن تشغيل السكريبت بدون المكتبات المطلوبة: {getattr(missing_custom_modules_error, 'args', missing_custom_modules_error)}"
        )
        raise RuntimeError("الموديلات المخصصة غير متاحة.")

    if DOTENV_AVAILABLE:
        load_dotenv()

    logger.info("📦 بدء مهمة التحديث المجدولة (Async)...")
    logger.info(f"🖥️ نظام التشغيل: {platform.system()} {platform.release()}")
    logger.info(f"🐍 إصدار Python: {platform.python_version()}")
    logger.info("=" * 60)

    try:
        _check_required_env_vars()
        # تهيئة مديري قواعد البيانات
        adapters = _initialize_services()
        scraper_adapter = _RunScopedScraper(CbeScraper())
        # ربط عداد الفشل المتتالي بقاعدة البيانات ليبقى محفوظًا بين التشغيلات
        _init_failure_tracker(engine=getattr(adapters[0], "engine", None))

        logger.info(
            f"{'🔄' if force_refresh else '⏳'} جاري جلب البيانات {'مع تجاهل الكاش' if force_refresh else 'من الكاش'}..."
        )
        logger.info("📊 سيتم التحقق من التكرار قبل الحفظ لتجنب البيانات المكررة")

        updated = None
        save_success = False
        # حالة صفحة النتائج لما مفيش حفظ أصلًا (مش منشورة / الشكل اتغير):
        # dict بنمرره للمعالجة بدل ما يقع في فرع الفشل ويعمل تشغيلة حمرا.
        page_state = None

        # منطق الحفظ المحسن - يحفظ فقط في قاعدة بيانات واحدة أولاً للتحقق من التكرار
        # جرب أولاً مع أول قاعدة بيانات متاحة
        primary_adapter = adapters[0]
        try:
            updated_result = await safe_fetch_and_update(
                scraper_adapter, primary_adapter, force_refresh
            )

            if isinstance(updated_result, dict):
                page_state = updated_result
                state = str(page_state.get("state") or "")
                reason = str(page_state.get("reason") or "")
                if state == "LAYOUT_CHANGED":
                    # الشكل اتغير = عطل يستاهل تنبيه واحد، لكن مش فشل حفظ:
                    # التشغيلة تفضل خضرا والتنبيه بيطلع من المعالجة تحت.
                    logger.error(f"⚠️ شكل صفحة النتائج اتغير: {reason}")
                else:
                    logger.info(
                        "ℹ️ صفحة النتائج غير منشورة اليوم (لا توجد نتائج جديدة) — "
                        "التشغيل ناجح ولا يحتاج تنبيهًا."
                    )
                updated = False
                save_success = True

            elif updated_result is True:
                logger.info(
                    f"✅ تم تحديث البيانات بنجاح في {type(primary_adapter).__name__}."
                )
                updated = True
                save_success = True

                # الحفظ في أي قاعدة تانية بعد القاعدة الرئيسية. مفيش تانية
                # دلوقتي: مع POSTGRES_URI مفيش غير Postgres، ومن غيره مفيش غير
                # SQLite. الحلقة سايبينها لأنها المكان الوحيد اللي بيسجل فشل حفظ
                # ثانوي لو رجعت قاعدة تانية يومًا ما.
                for adapter in adapters[1:]:
                    name = type(adapter).__name__
                    try:
                        extra = await safe_fetch_and_update(
                            scraper_adapter, adapter, force_refresh
                        )
                    except Exception as e:
                        extra = None
                        logger.error(f"❌ فشل الحفظ في {name}: {e}", exc_info=True)
                    # النتيجة بتتفحص فعلًا: None = الحفظ فشل (قبل كده كان بيتسجل "تم" حتى لو فشل)
                    if extra is True:
                        logger.info(f"✅ تم تحديث البيانات في {name} أيضاً.")
                    elif extra is False:
                        logger.info(f"ℹ️ {name} محدّثة بالفعل (بيانات مطابقة).")
                    else:
                        logger.error(
                            f"❌ لم يتم الحفظ في {name} (القاعدة الرئيسية اتحدّثت)."
                        )
                        _send_alert(
                            f"القاعدة الرئيسية اتحدّثت لكن الحفظ في {name} فشل",
                            severity="warning",
                            kind="secondary_save_failed",
                        )

            elif updated_result is False:
                logger.info(
                    f"ℹ️ البيانات مكررة في {type(primary_adapter).__name__} - لا حاجة للتحديث."
                )
                updated = False
                save_success = True

                # إذا كانت البيانات مكررة، لا نحتاج لحفظها في باقي قواعد البيانات

            else:
                logger.error(
                    f"❌ فشل في تحديث البيانات في {type(primary_adapter).__name__}."
                )
                save_success = False

        except PartialScrapeError:
            # الحارس بتاع السحب الناقص بعت تنبيه partial_scrape خلاص، ومش عاوزين
            # رسالة update_failed تانية لنفس العطل. بنطلعها عشان الفشل يفضل واضح.
            raise
        except Exception as e:
            logger.error(
                f"❌ فشل الحفظ في {type(primary_adapter).__name__}: {e}", exc_info=True
            )
            save_success = False

        if updated:
            # نمرر أول adapter متاح للمراجعة
            logger.info("🎉 تم تحديث البيانات بنجاح!")
            await asyncio.to_thread(
                _process_update_result_blocking, updated, adapters[0]
            )
        elif not save_success:
            raise RuntimeError("❌ فشل الحفظ في جميع قواعد البيانات المتاحة.")
        else:
            # إذا لم يتم التحديث فعليًا (البيانات مكررة)، نستخدم أي محول متاح للتحقق
            logger.info("ℹ️ البيانات لم تتغير - لا حاجة للتحديث")
            await asyncio.to_thread(
                _process_update_result_blocking,
                page_state if page_state is not None else updated,
                adapters[0],
            )

    except PartialScrapeError as e:
        # تنبيه partial_scrape اتبعت من الحارس نفسه. رسالة update_failed هنا كانت
        # بتخلي العطل الواحد يوصل مرتين على تليجرام، فبنسكت عنها والتشغيلة تفضل حمرا.
        count = _increment_failure_count()
        logger.critical(f"❗ سحب ناقص: الكتابة اتلغت (فشل متتالي رقم {count}): {e}")
        _consecutive_failures_alert(count)
        raise
    except asyncio.TimeoutError as e:
        logger.error(f"⏰ {str(e)}")
        count = _increment_failure_count()
        _consecutive_failures_alert(count)
        raise
    except Exception as e:
        logger.error(f"❌ خطأ في جلب البيانات أو المعالجة: {e}", exc_info=True)
        count = _increment_failure_count()
        # سجل التفاصيل وأرسل تنبيه
        error_details = f"❗ فشل التحديث المجدول: {e} (فشل متتالي رقم {count})\n\nتفاصيل:\n{traceback.format_exc()}"
        logger.critical(error_details)
        if os.environ.get("SENTRY_DSN") and SENTRY_AVAILABLE:
            try:
                sentry_sdk.capture_exception(e)
            except Exception:
                pass
        _send_alert(
            f"فشل التحديث: {str(e)} (فشل متتالي رقم {count})",
            severity="critical",
            kind="update_failed",
            # على تليجرام: نوع الخطأ بس (نص الخطأ ممكن يحمل روابط أو بيانات اتصال)
            telegram_text=f"فشل التحديث ({type(e).__name__}) - فشل متتالي رقم {count}",
        )
        _consecutive_failures_alert(count)
        raise
    finally:
        logger.info("=" * 60)
        logger.info("🛑 انتهاء تنفيذ المهمة المجدولة.")
        # إغلاق اتصالات PostgreSQL المفتوحة
        try:
            from postgres_manager import dispose_shared_engines

            dispose_shared_engines()
        except Exception:
            pass


# ---------------------------
# دالة لتشغيل main بأمان (مع معالجة Windows event loop)
# ---------------------------
def run_main_safely(force_refresh: bool):
    """
    يشغّل الدالة الرئيسية مع معالجة خاصة لأنظمة Windows لسياسة الـ event loop.
    """

    if platform.system() == "Windows":
        try:
            asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
        except Exception as e:
            logger.warning(f"فشل تعيين event loop policy: {e}")

        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(main(force_refresh))
        except KeyboardInterrupt:
            print("\n⏹️ تم إيقاف السكريبت بواسطة المستخدم")
        finally:
            logger.info("🔄 تنظيف مهام asyncio...")
            try:
                tasks = asyncio.all_tasks(loop=loop)
                for task in tasks:
                    task.cancel()
                group = asyncio.gather(*tasks, return_exceptions=True)
                loop.run_until_complete(asyncio.wait_for(group, timeout=5.0))
            except asyncio.TimeoutError:
                logger.warning("⚠️ تجاوز الوقت المسموح به أثناء تنظيف المهام.")
            except Exception as e:
                logger.error(f"Error during asyncio cleanup: {e}", exc_info=True)
            finally:
                try:
                    loop.close()
                except Exception:
                    pass
                asyncio.set_event_loop(None)
    else:
        try:
            asyncio.run(main(force_refresh))
        except KeyboardInterrupt:
            print("\n⏹️ تم إيقاف السكريبت بواسطة المستخدم")
            sys.exit(0)


# ---------------------------
# CLI entrypoint
# ---------------------------
if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Update Treasury Bill data from CBE to your database.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
أمثلة الاستخدام:
  python update_data.py                    # تحديث عادي
  python update_data.py --force-refresh    # تحديث مع تجاهل الكاش

متغيرات البيئة (PostgreSQL لو POSTGRES_URI مضبوط، وإلا نسخة SQLite المحلية):
  POSTGRES_URI                 # (اختياري) رابط قاعدة البيانات PostgreSQL
  SENTRY_DSN                   # (اختياري) رابط Sentry للأخطاء
  SLACK_WEBHOOK_URL            # (اختياري) رابط Slack للتنبيهات
  ALERTS_ENABLED               # (اختياري) تفعيل التنبيهات (افتراضي: true)
  ALERTS_THRESHOLD             # (اختياري) حد التنبيهات (افتراضي: 0.5)
  TELEGRAM_BOT_TOKEN           # (لاستيراد) توكن بوت تليجرام لإرسال التنبيهات
  TELEGRAM_CHAT_ID             # (لاستيراد) chat_id لاستقبال التنبيهات
        """,
    )
    parser.add_argument(
        "--force-refresh",
        action="store_true",
        help="Bypass the cache and force a fresh data fetch from the website.",
    )
    args = parser.parse_args()

    print(f"🚀 بدء تشغيل السكريبت على {platform.system()}")
    print(f"🔧 معاملات التشغيل: force_refresh={args.force_refresh}")

    try:
        with suppress_streamlit_warnings():
            run_main_safely(force_refresh=args.force_refresh)
        print(f"📬 التنبيهات: {ALERT_SUMMARY}")
        print("✅ تم تشغيل السكريبت بنجاح")
        print(f"{RESULT_MARKER}: {LAST_RESULT}")
        sys.exit(0)
    except KeyboardInterrupt:
        print("\n⏹️ تم إيقاف السكريبت بواسطة المستخدم")
        sys.exit(0)
    except Exception as e:
        print(f"💥 فشل تشغيل السكريبت: {e}")
        traceback.print_exc()
        sys.exit(1)
