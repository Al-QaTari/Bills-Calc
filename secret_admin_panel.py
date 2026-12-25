import hashlib
import html
import json
import logging
import os
import threading
import time
from datetime import datetime, timedelta

import pandas as pd
import requests
import streamlit as st
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerifyMismatchError

import db_access
import update_runner
from tenors import yield_change_alerts
from timeutil import cairo_now, cairo_tz
from utils import counted, format_date, format_datetime, format_time, notify

# تهيئة logger
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s - %(levelname)s - %(message)s",
    handlers=[logging.StreamHandler()],
)
logger = logging.getLogger(__name__)

# Constants
# نفس المسار اللي update_data.py بيستخدمه (جنب الكود، مش حسب مجلد التشغيل)
ALERT_CACHE_FILE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "sent_alerts_cache.json"
)
CACHE_DURATION = 24  # ساعة
PANEL_TIMEOUT = 300  # 5 دقائق
MAX_LOGIN_ATTEMPTS = 3


# حماية التخمين من غير أي انتظار: عدّاد لكل جلسة + عدّاد عام لكل الجلسات (بيتفحص فورًا).
ADMIN_LOCK_SECONDS = 300
_ADMIN_GLOBAL_MAX_FAILS = 10
_ADMIN_GLOBAL_WINDOW = 600
_admin_fails: list = []
_admin_global_locked_until = 0.0
_admin_lock = threading.Lock()


def _record_admin_fail() -> None:
    global _admin_global_locked_until
    now = time.time()
    with _admin_lock:
        _admin_fails[:] = [t for t in _admin_fails if now - t < _ADMIN_GLOBAL_WINDOW]
        _admin_fails.append(now)
        if len(_admin_fails) >= _ADMIN_GLOBAL_MAX_FAILS:
            _admin_global_locked_until = now + ADMIN_LOCK_SECONDS
            _admin_fails.clear()


def _admin_login_locked() -> bool:
    if time.time() < _admin_global_locked_until:
        return True
    return time.time() < float(st.session_state.get("admin_locked_until", 0))


def _rerun_here() -> None:
    """
    إعادة تشغيل الجزء الحالي بس لو احنا جوه إعادة تشغيل fragment، وإلا الصفحة كلها.
    st.rerun(scope="fragment") بيطلّع StreamlitInvalidLayoutContextError لو اتنفّذ وفيه
    تشغيل كامل شغال (مثلاً الضغط على زر القفل أثناء التحديث).
    """
    try:
        st.rerun(scope="fragment")
    except st.errors.StreamlitAPIException:
        st.rerun()


class AlertManager:
    def __init__(self, engine=None):
        # القاعدة هي المصدر الدائم للتنبيهات اللي اتبعتت. الملف المحلي (الكاش)
        # بيضيع مع كل تشغيل على Streamlit Cloud، فكان التنبيه الواحد ممكن يوصل
        # مرتين: مرة من التشغيل المجدول (اللي بيستخدم القاعدة) ومرة من اللوحة.
        self.engine = engine
        self._init_db_table()
        self.cache = self._load_cache()

    def _init_db_table(self):
        """فحص جدول التنبيهات. الإنشاء ملك الترحيلات، والتطبيق مابينشئش جداول."""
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
            logger.error(f"{e} اللوحة هتشتغل من غير سجل التنبيهات في القاعدة.")
            self.engine = None
        except Exception as e:  # noqa: BLE001
            logger.warning(f"تعذر قراءة جدول التنبيهات ({type(e).__name__})")
            self.engine = None

    def _db_has(self, alert_hash: str) -> bool:
        if self.engine is None:
            return False
        from sqlalchemy import text

        try:
            with self.engine.connect() as conn:
                row = conn.execute(
                    text("SELECT 1 FROM sent_alerts WHERE alert_hash = :h"),
                    {"h": alert_hash},
                ).first()
            return row is not None
        except Exception as e:  # noqa: BLE001
            # قبل كده الاستثناء كان بيطلع من هنا وبيوقّف اللوحة. ونصه مش بيتطبع
            # لأنه فيه رابط القاعدة وكلمة السر. والنتيجة إن التنبيه ممكن يتعاد،
            # فلازم تتسجل كخطأ مش تتحول لصمت.
            logger.error(
                "تعذر قراءة سجل التنبيهات (%s): مش قادر أتأكد إن التنبيه اتبعت "
                "قبل كده، فهيتعاد إرساله",
                type(e).__name__,
            )
            return False

    def _db_mark(self, alert_hash: str) -> bool:
        """بترجع True لو احنا اللي سجلناه، وFalse لو حد سبقنا (ومنبعتش تاني)."""
        if self.engine is None:
            return False
        from sqlalchemy import text
        from sqlalchemy.exc import IntegrityError

        try:
            with self.engine.begin() as conn:
                conn.execute(
                    text(
                        "INSERT INTO sent_alerts (alert_hash, sent_at) VALUES (:h, :t)"
                    ),
                    {"h": alert_hash, "t": datetime.now().isoformat()},
                )
            return True
        except IntegrityError:
            return False
        except Exception as e:  # noqa: BLE001
            logger.warning(f"تعذر تسجيل التنبيه في القاعدة ({e})")
            return False

    def _load_cache(self) -> dict:
        """تحميل كاش التنبيهات مع إنشاء ملف جديد إذا لم يكن موجود"""
        try:
            if not os.path.exists(ALERT_CACHE_FILE):
                self._save_cache(
                    {"alerts": {}, "last_cleanup": datetime.now().isoformat()}
                )
                logger.info("تم إنشاء ملف كاش تنبيهات جديد")

            with open(ALERT_CACHE_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except (json.JSONDecodeError, IOError) as e:
            logger.warning(f"فشل تحميل الذاكرة المؤقتة: {e}")
            return {"alerts": {}, "last_cleanup": datetime.now().isoformat()}

    def _save_cache(self, cache: dict) -> bool:
        """حفظ الكاش مع معالجة الأخطاء"""
        try:
            cache["last_cleanup"] = datetime.now().isoformat()
            with open(ALERT_CACHE_FILE, "w", encoding="utf-8") as f:
                json.dump(cache, f, ensure_ascii=False, indent=2)
            return True
        except IOError as e:
            logger.error(f"فشل حفظ الذاكرة المؤقتة: {e}")
            return False

    def _generate_hash(self, alert: dict) -> str:
        """توليد هاش فريد للتنبيه"""
        key = f"{alert['tenor']}_{alert['latest_date']}_{alert['previous_date']}_{alert['change_percent']:.2f}"
        return hashlib.md5(key.encode("utf-8")).hexdigest()

    def is_duplicate(self, alert: dict) -> bool:
        """التحقق إذا التنبيه تم إرساله من قبل (القاعدة أولًا، والملف بديل)"""
        alert_hash = self._generate_hash(alert)
        if self.engine is not None:
            return self._db_has(alert_hash)
        self.cache = self._cleanup_old_entries()
        return alert_hash in self.cache.get("alerts", {})

    def mark_sent(self, alert: dict) -> bool:
        """تسجيل التنبيه كمرسل"""
        alert_hash = self._generate_hash(alert)
        if self.engine is not None:
            return self._db_mark(alert_hash)
        self.cache["alerts"][alert_hash] = {
            "timestamp": datetime.now().isoformat(),
            "tenor": alert["tenor"],
            "latest_date": alert["latest_date"],
            "change_percent": alert["change_percent"],
        }
        return self._save_cache(self.cache)

    def _cleanup_old_entries(self) -> dict:
        """حذف التنبيهات القديمة من الكاش"""
        cutoff_time = datetime.now() - timedelta(hours=CACHE_DURATION)
        cleaned_cache = {"alerts": {}}

        for alert_hash, alert_data in self.cache.get("alerts", {}).items():
            try:
                alert_time = datetime.fromisoformat(alert_data["timestamp"])
                if alert_time > cutoff_time:
                    cleaned_cache["alerts"][alert_hash] = alert_data
            except (ValueError, KeyError):
                continue

        return cleaned_cache

    def clear_cache(self) -> int:
        """مسح الذاكرة المؤقتة المحلية، وإرجاع عدد السجلات اللي اتشالت.

        الملف المحلي كاش بس. جدول sent_alerts في القاعدة هو سجل الإرسال ومنع
        التكرار، ومابنلمسوش هنا: مسحه كان بيسمح بإرسال نفس التنبيه تاني، ويضيع
        سجل اللي اتبعت فعلًا.
        """
        cleared = len(self.cache.get("alerts", {}))
        try:
            if os.path.exists(ALERT_CACHE_FILE):
                os.remove(ALERT_CACHE_FILE)
                logger.info("تم مسح الذاكرة المؤقتة بنجاح")
        except Exception as e:
            logger.error(f"فشل مسح الذاكرة المؤقتة: {e}")
            return 0
        self.cache = {"alerts": {}, "last_cleanup": datetime.now().isoformat()}
        return cleared

    def get_stats(self) -> dict:
        """إحصائيات التنبيهات: العدد من القاعدة لو موجودة، وإلا من الكاش المحلي."""
        total = len(self.cache.get("alerts", {}))
        if self.engine is not None:
            from sqlalchemy import text

            try:
                with self.engine.connect() as conn:
                    stored = conn.execute(
                        text("SELECT count(*) FROM sent_alerts")
                    ).scalar()
                total = int(stored or 0)
            except Exception as e:  # noqa: BLE001
                logger.warning(f"تعذر قراءة عدد التنبيهات من القاعدة ({e})")
        return {
            "total_alerts": total,
            # عدد اللي في الملف المحلي بس: اللي الزرار بيقدر يمسحه فعلًا.
            "cache_alerts": len(self.cache.get("alerts", {})),
            "last_cleanup": self.cache.get("last_cleanup", "غير متوفر"),
            "cache_file_exists": os.path.exists(ALERT_CACHE_FILE),
        }


class DatabaseManager:
    def __init__(self, data_store):
        self.data_store = data_store

    def get_latest_data(self):
        return self.data_store.load_latest_data()[0]

    def get_all_data(self):
        return self.data_store.load_all_historical_data()

    def check_yield_changes(self, threshold: float = 0.5) -> list:
        """تنبيهات تغيّر العائد (نفس منطق بقية التطبيق في tenors)."""
        return yield_change_alerts(self.get_all_data(), threshold)

    def clear_all_data(self):
        """مسح جميع البيانات"""
        self.data_store.clear_all_data()


class AuthSystem:
    def __init__(self, master_pass: str = ""):
        self.ph = PasswordHasher()
        # لا توجد كلمة مرور افتراضية: المستودع عام، فأي افتراضي يصبح معروفًا للجميع
        self.master_pass = master_pass or os.environ.get("ADMIN_PANEL_PASSWORD")
        if not self.master_pass:
            logger.critical(
                "FATAL: ADMIN_PANEL_PASSWORD environment variable is not set!"
            )
            raise ValueError("Admin password is not configured.")
        self.encrypted_pass = self.ph.hash(self.master_pass)

    def verify(self, input_pass: str) -> bool:
        """التحقق من كلمة المرور"""
        try:
            if not self.encrypted_pass or not isinstance(self.encrypted_pass, str):
                return False
            self.ph.verify(self.encrypted_pass, input_pass)
            return True
        except (VerifyMismatchError, InvalidHashError):
            return False


# أعمدة جدول قاعدة البيانات بترتيبها من اليمين لليسار: (المفتاح، العنوان، الاسم التقني).
# عمود actual_days مقصود إنه مش هنا: توحيد الآجال بيضيفه للحسابات كنسخة من الأجل،
# وعرضه في الجدول كان بيكرر نفس الرقم في عمود خامس.
DB_TABLE_COLUMNS = (
    ("session_date", "تاريخ الجلسة", "session_date"),
    ("tenor", "الأجل (يوم)", "tenor"),
    ("yield", "العائد %", "yield"),
    ("scrape_date", "تاريخ السحب", "scrape_date"),
)

TABLE_EMPTY_CELL = "—"


def _panel_date(value) -> str:
    """تاريخ العرض يوم/شهر/سنة، وأي نص مش تاريخ بيرجع زي ما هو.

    التنسيق صريح زي باقي التطبيق (tenors._session_dt): استنتاج pandas الافتراضي
    بيقرا «06/12/2026» شهر/يوم، فكان بيقلب اليوم والشهر في صمت لكل يوم <= 12.
    """
    if value is None:
        return ""
    try:
        if isinstance(value, str):
            stamp = pd.to_datetime(value.strip(), format="%d/%m/%Y", errors="coerce")
        else:
            stamp = pd.to_datetime(value, errors="coerce")
    except (TypeError, ValueError):
        return str(value)
    if stamp is None or pd.isna(stamp):
        return str(value)
    return format_date(stamp)


def _panel_stamp(value):
    """تاريخ السحب وساعته: (التاريخ، الساعة) بتوقيت القاهرة.

    المخزّن في القاعدة UTC، والمعروض بتوقيت القاهرة زي باقي التطبيق.
    """
    if value is None:
        return ("", "")
    try:
        stamp = pd.to_datetime(value, errors="coerce", utc=True)
    except (TypeError, ValueError):
        return (str(value), "")
    if stamp is None or pd.isna(stamp):
        return (str(value), "")
    local = stamp.tz_convert(cairo_tz())
    return (format_date(local), format_time(local))


def _panel_text(column: str, value) -> str:
    """نص خانة واحدة في جدول قاعدة البيانات."""
    if value is None or (not isinstance(value, str) and pd.isna(value)):
        return TABLE_EMPTY_CELL
    if column == "tenor":
        return f"{int(value)}"
    if column == "yield":
        return f"{float(value):.3f}"
    if column == "session_date":
        return _panel_date(value) or TABLE_EMPTY_CELL
    return str(value)


def _panel_table_html(df) -> str:
    """جدول قاعدة البيانات كـ HTML: عنوان عربي وتحته الاسم التقني، وساعة السحب
    تحت تاريخها.

    شبكة Streamlit بتقبل عنوان واحد لكل عمود، فمفيش مكان للاسم التقني تحته،
    ومفيش خانة بسطرين لتاريخ وساعة السحب. أي نص بيتحط في HTML بيتعمله escape
    هنا عند نقطة الحقن.
    """
    heads = "".join(
        f"<th scope='col'><span class='admin-db-head'>{html.escape(title)}</span>"
        f"<span class='admin-db-key'>{html.escape(technical)}</span></th>"
        for _, title, technical in DB_TABLE_COLUMNS
    )
    rows = []
    for _, row in df.iterrows():
        cells = []
        for column, _, _ in DB_TABLE_COLUMNS:
            value = row[column] if column in df.columns else None
            if column == "scrape_date":
                day, clock = _panel_stamp(value)
                clock_html = (
                    f"<span class='admin-db-time'>{html.escape(clock)}</span>"
                    if clock
                    else ""
                )
                cells.append(
                    "<td class='admin-db-stamp'>"
                    f"<span>{html.escape(day or TABLE_EMPTY_CELL)}</span>"
                    f"{clock_html}</td>"
                )
                continue
            css = " class='admin-db-yield'" if column == "yield" else ""
            cells.append(f"<td{css}>{html.escape(_panel_text(column, value))}</td>")
        rows.append("<tr>" + "".join(cells) + "</tr>")
    return (
        "<div class='admin-db-table-wrap'>"
        "<table class='admin-db-table' dir='rtl'>"
        f"<thead><tr>{heads}</tr></thead>"
        f"<tbody>{''.join(rows)}</tbody></table></div>"
    )


class UIManager:
    """أجزاء اللوحة المشتركة بين التبويبات.

    الشكل واحد في كل التبويبات: هيدر فيه أيقونة واحدة جنب العنوان (الأيقونة
    بتتكتب هنا مرة واحدة، مش جوّه نص العنوان كمان)، وشرايط قياس صغيرة على
    الطرف التاني، وخط فاصل تحتهم.
    """

    @staticmethod
    def _metric_html(label: str, value: str) -> str:
        return (
            "<span class='admin-metric'>"
            f"<span class='admin-metric-label'>{label}</span>"
            f"<span class='admin-metric-value'>{value}</span>"
            "</span>"
        )

    @staticmethod
    def render_header(title: str, icon: str = "", metrics=None):
        icon_html = f"<span class='admin-icon-chip'>{icon}</span>" if icon else ""
        chips = "".join(
            UIManager._metric_html(label, value) for label, value in (metrics or [])
        )
        st.markdown(
            f"""
            <div class='admin-header'>
                <span class='admin-head-title'>
                    {icon_html}
                    <h3>{title}</h3>
                </span>
                <span class='admin-head-metrics'>{chips}</span>
            </div>
            """,
            unsafe_allow_html=True,
        )

    @staticmethod
    def render_hairline():
        """الخط الرقيق اللي بيفصل الهيدر عن المحتوى."""
        st.markdown("<div class='admin-hairline'></div>", unsafe_allow_html=True)

    @staticmethod
    def render_stat_bar(items):
        """شريط قياسات فوق الجدول: خلاياه بالتساوي وبينها فواصل رقيقة."""
        cells = "".join(UIManager._metric_html(label, value) for label, value in items)
        st.markdown(f"<div class='admin-statbar'>{cells}</div>", unsafe_allow_html=True)


@st.cache_resource(show_spinner=False)
def _get_auth_system(password: str) -> AuthSystem:
    """يتبني مرة واحدة لكل كلمة مرور بدل كل rerun (argon2 hash غالي).

    الاسم مش بيبدأ بشرطة سفلية عمدًا: Streamlit بيستثني أي باراميتر بيبدأ بـ _
    من مفتاح الكاش، فلما كان الاسم _password كان تغيير ADMIN_PANEL_PASSWORD
    مش بيسري غير بعد إعادة تشغيل البروسيس، وكلمة المرور القديمة تفضل شغالة.
    دلوقتي الكلمة جزء من مفتاح الكاش، فأي تغيير بيبني نظام مصادقة جديد فورًا.
    """
    return AuthSystem(password)


def database_label(data_store) -> str:
    """اسم قاعدة البيانات اللي اللوحة شغالة عليها، بشكل صريح للمستخدم."""
    if getattr(data_store, "is_fallback", False):
        return "SQLite المحلية (نسخة احتياطية للقراءة فقط)"
    return "PostgreSQL"


def destructive_allowed(data_store):
    """هل يجوز تشغيل إجراء مدمّر على قاعدة البيانات دي؟

    بيرجع (مسموح, سبب_الرفض). لما التطبيق يكون واقع على نسخة SQLite
    المحلية، المسح بيتمسح على الملف المحلي القديم بينما قاعدة البيانات
    الحقيقية زي ما هي، والرسالة بتقول "تم المسح بنجاح!" وهي كذبة.
    """
    if getattr(data_store, "is_fallback", False):
        return (
            False,
            "الإجراء متوقف: التطبيق شغال دلوقتي على نسخة SQLite المحلية "
            "لأن PostgreSQL غير متاح. المسح هنا هيمسح النسخة المحلية بس "
            "وقاعدة البيانات الحقيقية هتفضل زي ما هي. رجّع الاتصال بـ "
            "PostgreSQL وجرّب تاني.",
        )
    return True, ""


class SecretAdminPanel:
    def __init__(self, data_store):
        self.data_store = data_store
        self.alert_manager = AlertManager(engine=getattr(data_store, "engine", None))
        self.db_manager = DatabaseManager(data_store)
        self.auth = _get_auth_system(os.environ.get("ADMIN_PANEL_PASSWORD", ""))
        self.ui = UIManager()
        self.telegram_token = os.environ.get("TELEGRAM_BOT_TOKEN")
        self.telegram_chat_id = os.environ.get("TELEGRAM_CHAT_ID")
        self._init_session()

    def _init_session(self):
        if "panel_active" not in st.session_state:
            st.session_state.update(
                {
                    "panel_active": False,
                    "panel_expiry": 0,
                    "attempts": 0,
                    "password_requested": False,
                }
            )

    @st.fragment
    def _render_login(self):
        """عرض صفحة تسجيل الدخول"""
        if st.button("🔒", key="secret_button"):
            st.session_state.password_requested = True
            _rerun_here()

        if st.session_state.get("password_requested", False):
            with st.form("admin_login_form"):
                password = st.text_input("كلمة المرور:", type="password")
                submitted = st.form_submit_button("تسجيل الدخول")
            if submitted:
                # القفل بيتفحص الأول وبشكل فوري: مفيش sleep ولا انتظار، والرد بيظهر في نفس اللحظة
                if _admin_login_locked():
                    notify(
                        "error",
                        "محاولات كثيرة خاطئة. انتظر قليلًا ثم أعد المحاولة.",
                    )
                elif self.auth.verify(password):
                    st.session_state.panel_active = True
                    st.session_state.panel_expiry = time.time() + PANEL_TIMEOUT
                    st.session_state.attempts = 0
                    st.rerun()
                else:
                    st.session_state.attempts += 1
                    _record_admin_fail()
                    if st.session_state.attempts >= MAX_LOGIN_ATTEMPTS:
                        st.session_state.admin_locked_until = (
                            time.time() + ADMIN_LOCK_SECONDS
                        )
                        st.session_state.attempts = 0
                        notify("error", "تم تجاوز الحد الأقصى لمحاولات الدخول")
                        return True
                    remaining = MAX_LOGIN_ATTEMPTS - st.session_state.attempts
                    notify(
                        "error",
                        f"خطأ! تبقّى لك {counted(remaining, 'attempt')}",
                    )
        return False

    def _panel_still_active(self) -> bool:
        """هل الجلسة لسه شغالة؟

        التبويبات بقت fragments: الضغط على أي زرار بيعيد رسم التبويب بس، مش الصفحة
        كلها. فلو الاعتماد على الـ rerun الكامل بس، الجلسة ممكن تفضل مفتوحة بعد
        الـ PANEL_TIMEOUT. الفحص هنا بيغطي الحالة دي.
        """
        if not st.session_state.get("panel_active", False):
            return False
        if time.time() > st.session_state.get("panel_expiry", 0):
            st.session_state.panel_active = False
            st.rerun()
            return False
        return True

    def _render_tabs(self):
        """عرض تبويبات اللوحة"""
        with st.container(key="admin_panel"):
            # اللوحة بتقول دايمًا على أي قاعدة بيانات شغالة عليها
            st.caption(f"قاعدة البيانات: {database_label(self.data_store)}")
            tab1, tab2, tab3, tab4 = st.tabs(
                [
                    "النظام ⚙️",
                    "قاعدة البيانات 🗃️",
                    "تليجرام 📱",
                    "منطقة الخطر ⚠️",
                ]
            )

            with tab1:
                self._render_system_tab()
            with tab2:
                self._render_database_tab()
            with tab3:
                self._render_telegram_tab()
            with tab4:
                self._render_danger_tab()

    @st.fragment
    def _render_system_tab(self):
        """تبويب النظام"""
        if not self._panel_still_active():
            return
        remaining = max(0, int(st.session_state.panel_expiry - time.time()))
        self.ui.render_header(
            "معلومات النظام",
            "🔧",
            metrics=[
                (
                    "حالة الجلسة",
                    "نشطة ✅" if st.session_state.panel_active else "غير نشطة ❌",
                ),
                ("الوقت المتبقي", f"{remaining} ثانية"),
            ],
        )
        self.ui.render_hairline()

        tests_col, update_col = st.columns([1.55, 1], gap="medium")

        with tests_col:
            with st.container(key="admin_tests_card"):
                st.markdown(
                    "<div class='admin-card-title'>📡 اختبار الاتصالات</div>",
                    unsafe_allow_html=True,
                )
                db_col, telegram_col, send_col = st.columns(
                    [1.3, 1.05, 0.62], vertical_alignment="center"
                )
                with db_col:
                    if st.button(
                        "اختبار قاعدة البيانات 🔍",
                        width="stretch",
                        key="admin_test_db",
                    ):
                        if self.db_manager.get_latest_data().empty:
                            notify("error", "❌ لا توجد بيانات")
                        else:
                            notify("success", "✅ قاعدة البيانات متاحة")
                with telegram_col:
                    if st.button(
                        "اختبار تليجرام 📱",
                        width="stretch",
                        key="admin_test_telegram",
                    ):
                        if not self.telegram_token or not self.telegram_chat_id:
                            notify("error", "❌ إعدادات تليجرام غير مكتملة")
                        else:
                            try:
                                response = requests.get(
                                    f"https://api.telegram.org/bot{self.telegram_token}/getMe",
                                    timeout=5,
                                )
                                if response.ok:
                                    notify("success", "✅ اتصال تليجرام نشط")
                                else:
                                    notify(
                                        "error",
                                        f"فشل الاتصال: {response.status_code}",
                                    )
                            except requests.exceptions.RequestException as e:
                                logger.error(
                                    f"Telegram connection test failed: {type(e).__name__}"
                                )
                                notify("error", "خطأ في الاتصال")
                with send_col:
                    if st.button("إرسال 📨", width="content", key="admin_send_test"):
                        ok, detail = self._send_test_message()
                        if ok:
                            notify(
                                "success",
                                "تم إرسال الرسالة. افتح تليجرام وتأكد من وصولها.",
                            )
                        else:
                            notify("error", f"لم تُرسل: {detail}")

        with update_col:
            with st.container(key="admin_update_card"):
                st.markdown(
                    "<div class='admin-card-title'>🚀 التحديث الشامل</div>",
                    unsafe_allow_html=True,
                )
                state = update_runner.get_state()
                running = state["status"] == "running"
                if st.button(
                    "تشغيل التحديث الشامل 🚀",
                    type="primary",
                    width="stretch",
                    key="admin_update_run",
                ):
                    update_runner.start(force_refresh=True, kind="full")
                    st.rerun()

                # كارت النتيجة واحد بس لكل تشغيل، وبيطلع من الصفحة الرئيسية
                # (render_update_status) للنوعين، فمفيش سجل مكرر هنا.
                if not running:
                    if (
                        state["status"] == "success"
                        and (state.get("stdout") or "").strip()
                    ):
                        with st.expander("سجل التحديث 📄"):
                            st.code(state["stdout"], language="log")
                    elif state["status"] == "failed":
                        with st.expander("التفاصيل 🔍"):
                            st.code(state["stderr"], language="log")

    @st.fragment
    def _render_database_tab(self):
        """تبويب قاعدة البيانات"""
        if not self._panel_still_active():
            return
        self.ui.render_header("إدارة قاعدة البيانات", "🗃️")
        self.ui.render_hairline()

        try:
            data = self.db_manager.get_all_data()

            latest = self.data_store.get_latest_session_date()
            stats = [
                ("إجمالي السجلات", str(len(data))),
                ("أحدث تاريخ", _panel_date(latest) or "غير متوفر"),
            ]
            conn_uri = os.environ.get("POSTGRES_URI", "")
            if conn_uri:
                masked = (
                    conn_uri.split("@")[-1].split("/")[0]
                    if "://" in conn_uri
                    else "****"
                )
                stats.append(("الخادم", masked))

            with st.container(key="admin_db_card"):
                self.ui.render_stat_bar(stats)

                if not data.empty:
                    st.markdown(
                        _panel_table_html(data.head(50)),
                        unsafe_allow_html=True,
                    )
                    with st.container(key="admin_db_footer"):
                        csv = data.to_csv(index=False).encode("utf-8")
                        st.download_button(
                            label="تنزيل CSV 📥",
                            data=csv,
                            file_name="treasury_data.csv",
                            mime="text/csv",
                        )
                else:
                    st.info("لا توجد بيانات")

        except Exception as e:
            logger.error(f"خطأ في عرض تبويب قاعدة البيانات: {e}", exc_info=True)
            st.error(f"❌ خطأ في عرض البيانات: {str(e)}")

    @st.fragment
    def _render_telegram_tab(self):
        """تبويب تليجرام"""
        if not self._panel_still_active():
            return
        stats = self.alert_manager.get_stats()

        title_col, clear_col = st.columns([1.2, 1], vertical_alignment="center")
        with title_col:
            self.ui.render_header("تنبيهات تليجرام", "📱")
        with clear_col:
            # مفيش عدّاد للتنبيهات المسجلة: الجدول سجل إرسال ومنع تكرار، مش تنبيهات
            # مستنية توصله، وعرض رقمه كان بيوهم بغير كده.
            # والزرار بيظهر بس لما يكون فيه ذاكرة مؤقتة محلية فيها حاجة تتشال،
            # عشان اللوحة ماتقولش له أبدًا «مفيش حاجة تمسحها».
            if stats["cache_alerts"]:
                if st.button(
                    "مسح الذاكرة المؤقتة المحلية 🗑️",
                    key="admin_clear_alert_cache",
                ):
                    cleared = self.alert_manager.clear_cache()
                    self.alert_manager = AlertManager(
                        engine=getattr(self.data_store, "engine", None)
                    )
                    if cleared:
                        notify(
                            "success",
                            f"تم مسح {counted(cleared, 'alert')} من الذاكرة المؤقتة المحلية.",
                        )

        self.ui.render_hairline()

        if not self.telegram_token or not self.telegram_chat_id:
            st.warning("⚠️ إعدادات تليجرام غير مكتملة")
            with st.expander("دليل الإعداد"):
                st.markdown(
                    "1. أنشئ بوت تليجرام من BotFather.\n"
                    "2. أرسل رسالة إلى البوت الجديد.\n"
                    "3. احصل على معرّف المحادثة (chat_id) من:\n"
                    "   `https://api.telegram.org/botYOUR_TOKEN/getUpdates`\n"
                    "4. أضف المتغيرات في ملف `.env`."
                )
            return

        send_col, forced_col = st.columns(2, gap="medium")

        with send_col:
            with st.container(key="admin_send_card"):
                st.markdown(
                    "<div class='admin-note'><b>الإرسال العادي:</b>"
                    "<span>يرسل التنبيهات الجديدة فقط التي لم يتم إرسالها من قبل."
                    "</span></div>",
                    unsafe_allow_html=True,
                )
                if st.button(
                    "فحص وإرسال التنبيهات الجديدة 🔍",
                    type="primary",
                    width="stretch",
                    key="admin_send_new_alerts",
                ):
                    threshold = float(os.environ.get("ALERTS_THRESHOLD", "0.5"))
                    alerts = self.db_manager.check_yield_changes(threshold)

                    if not alerts:
                        notify("info", "لا توجد تغييرات.")
                    else:
                        new_alerts = [
                            alert
                            for alert in alerts
                            if not self.alert_manager.is_duplicate(alert)
                        ]
                        if not new_alerts:
                            notify(
                                "success",
                                "✅ لا توجد تنبيهات جديدة لإرسالها. "
                                "البيانات لم تتغير بشكل كبير.",
                            )
                        else:
                            success = 0
                            for alert in new_alerts:
                                message = self._generate_alert_message(alert)
                                if self._send_telegram(message):
                                    self.alert_manager.mark_sent(alert)
                                    success += 1

                            notify(
                                "success",
                                f"تم إرسال {success} من {len(new_alerts)} "
                                f"{counted(len(new_alerts), 'alert', with_number=False, zero='تنبيهات')} بنجاح.",
                            )

        with forced_col:
            with st.container(key="admin_force_card"):
                st.markdown(
                    "<div class='admin-note admin-note-danger'>"
                    "<b>⚠️ إرسال إجباري:</b>"
                    "<span>هذا الزر سيتجاهل سجل الإرسال ويرسل جميع "
                    "التغييرات المكتشفة حاليًا، حتى لو تم إرسالها من قبل.</span>"
                    "</div>",
                    unsafe_allow_html=True,
                )
                if st.button(
                    "إرسال إجباري لجميع التنبيهات 🚀",
                    type="primary",
                    width="stretch",
                    key="admin_send_forced_alerts",
                ):
                    try:
                        # استخدمنا 0.0 كحد أدنى لإرسال كل التغيرات
                        alerts = self.db_manager.check_yield_changes(0.0)

                        if not alerts:
                            notify("info", "لا توجد تغييرات ليتم إرسالها.")
                        else:
                            success_count = 0
                            for alert in alerts:
                                message = self._generate_alert_message(alert)
                                if self._send_telegram(message):
                                    self.alert_manager.mark_sent(alert)
                                    success_count += 1

                            notify(
                                "success",
                                f"تم إرسال {success_count} تنبيهًا إجباريًا.",
                            )
                    except Exception as e:
                        logger.error(
                            "forced telegram send failed: %s", type(e).__name__
                        )
                        notify("error", "حدث خطأ أثناء الإرسال الإجباري.")

    def _generate_alert_message(self, alert: dict) -> str:
        """توليد رسالة تنبيه"""
        emoji = "📈" if alert["direction"] == "زيادة" else "📉"
        return f"""
        {emoji} *تنبيه تغيير العائد* *الأجل:* {counted(alert['tenor'], 'day')}
        *التاريخ الحالي:* {alert['latest_date']}
        *التاريخ السابق:* {alert['previous_date']}

        *العائد الحالي:* {alert['latest_yield']:.3f}%
        *العائد السابق:* {alert['previous_yield']:.3f}%

        *{alert['direction']}:* {abs(alert['change_percent']):.3f}%
        🕒 {format_datetime(cairo_now())}
        """

    def _send_telegram(self, message: str) -> bool:
        """إرسال رسالة تليجرام"""
        if not self.telegram_token or not self.telegram_chat_id:
            logger.warning(
                "Telegram token or chat_id not configured. Cannot send message."
            )
            return False

        try:
            response = requests.post(
                f"https://api.telegram.org/bot{self.telegram_token}/sendMessage",
                json={
                    "chat_id": self.telegram_chat_id,
                    "text": message,
                    "parse_mode": "Markdown",
                    "disable_web_page_preview": True,
                },
                timeout=10,
            )
            return response.ok
        except requests.exceptions.RequestException as e:
            logger.error(f"خطأ في إرسال تليجرام: {type(e).__name__}")
            return False

    def _send_test_message(self):
        """رسالة اختبار حقيقية (sendMessage، مش getMe بس): بترجّع (نجح؟، السبب). مفيش بيانات ولا توكن في الرسالة."""
        if not self.telegram_token or not self.telegram_chat_id:
            return False, "TELEGRAM_BOT_TOKEN أو TELEGRAM_CHAT_ID غير مضبوط"
        try:
            response = requests.post(
                f"https://api.telegram.org/bot{self.telegram_token}/sendMessage",
                json={
                    "chat_id": self.telegram_chat_id,
                    "text": "✅ رسالة اختبار من حاسبة أذون الخزانة. لو وصلتك، فالتنبيهات تعمل.",
                },
                timeout=10,
            )
        except requests.exceptions.RequestException as e:
            return False, f"خطأ اتصال ({type(e).__name__})"
        if response.ok:
            return True, ""
        try:
            desc = str(response.json().get("description", ""))[:200]
        except ValueError:
            desc = ""
        return False, f"{response.status_code} {desc}".strip()

    def clear_all_data_guarded(self):
        """المسح الوحيد المتاح للوحة: يرفض على النسخة المحلية.

        بيرجع (تم, رسالة). لما القاعدة تكون PostgreSQL بينفّذ المسح زي
        الأول، ولما تكون SQLite احتياطية بيرفض من غير ما يلمس أي بيانات.
        """
        allowed, refusal = destructive_allowed(self.data_store)
        if not allowed:
            return False, refusal
        self.db_manager.clear_all_data()
        return True, "تم المسح بنجاح!"

    @st.fragment
    def _render_danger_tab(self):
        """تبويب منطقة الخطر"""
        if not self._panel_still_active():
            return
        self.ui.render_header("العمليات الحساسة", "⚠️")
        self.ui.render_hairline()
        # اللوحة لازم تقول على أي قاعدة بيانات بتشتغل قبل أي إجراء مدمّر
        allowed, refusal = destructive_allowed(self.data_store)
        st.caption(f"قاعدة البيانات: {database_label(self.data_store)}")
        if not allowed:
            st.error(refusal)
            return
        st.warning("⚠️ هذا الإجراء لا يمكن التراجع عنه!")

        with st.container(key="admin_danger_card"):
            input_col, action_col = st.columns([3, 1], vertical_alignment="bottom")
            with input_col:
                user_input = st.text_input(
                    "اكتب 'امسح كل شيء' للتأكيد:", key="confirm"
                ).strip()
            with action_col:
                if st.button(
                    "مسح جميع البيانات 🚫",
                    disabled=(user_input != "امسح كل شيء"),
                    width="stretch",
                    key="admin_clear_all_data",
                ):
                    try:
                        done, message = self.clear_all_data_guarded()
                        notify("success" if done else "error", message)
                        if done:
                            _rerun_here()
                    except Exception as e:
                        notify("error", f"❌ خطأ: {str(e)}")


def render_secret_admin_panel(data_store):
    """الدالة الرئيسية لعرض لوحة التحكم"""
    if os.environ.get("ENABLE_ADMIN_PANEL", "true").lower() != "true":
        return

    # بدون كلمة مرور مضبوطة تبقى اللوحة مخفية بدل أن تعمل بكلمة مرور معروفة
    if not os.environ.get("ADMIN_PANEL_PASSWORD"):
        logger.warning("ADMIN_PANEL_PASSWORD غير مضبوط: لوحة الإدارة السرية معطلة.")
        return

    try:
        panel = SecretAdminPanel(data_store)
        is_active = st.session_state.get("panel_active", False)
        expiry_time = st.session_state.get("panel_expiry", 0)

        if is_active and time.time() > expiry_time:
            st.session_state.panel_active = False
            st.rerun()
            return

        if st.session_state.get("panel_active", False):
            panel._render_tabs()
        else:
            panel._render_login()

    except Exception as e:
        logger.error(f"خطأ في عرض اللوحة: {str(e)}", exc_info=True)
        # مفيش st.error: الدالة دي بتتنفذ لكل زائر، ونص الخطأ ممكن يكشف تفاصيل داخلية. اللوج كفاية.
