"""
Treasury Bills Calculator - Main Application
حاسبة أذون الخزانة - التطبيق الرئيسي

This module contains the main Streamlit application for calculating
treasury bills yields and secondary market values.
"""

import logging
import os
import time

import sentry_sdk
import streamlit as st
from dotenv import load_dotenv

import constants as C
from db_manager import get_db_manager
from error_handler import suppress_websocket_errors
from secret_admin_panel import render_secret_admin_panel
from state_manager import StateManager
from ui.help_page import render_help_page
from ui.historical_data_view import render_historical_data_view
from ui.home_page import render_home_page
from ui.portfolio import render_portfolio_fragment
from ui.primary_yield_calculator import render_primary_yield_calculator_fragment
from ui.secondary_sale_calculator import render_secondary_sale_calculator_fragment
from utils import (
    load_auto_dismiss_script,
    load_css,
    load_header_offset_script,
    load_light_theme_css,
    load_polish_css,
    prepare_arabic_text,
    render_boot_cover,
    setup_logging,
)

# Load environment variables
load_dotenv()

# Initialize error suppression
suppress_websocket_errors()

# Initialize logging with better error handling
setup_logging(level=logging.WARNING)
logging.getLogger().setLevel(logging.WARNING)

# Initialize Sentry for error tracking
sentry_dsn = os.environ.get("SENTRY_DSN")
sentry_env = os.environ.get("SENTRY_ENVIRONMENT", "production")  # 👈 قيمة افتراضية


def _init_sentry(dsn: str, env: str) -> None:
    """تشغيل Sentry من غير ما أي عطل فيه يوقّع التطبيق (تتبع الأخطاء خدمة جانبية).

    التكاملات التلقائية مقفولة عن قصد: sentry_sdk.init بيستورد ويشغّل 39 تكامل، وأي
    ImportError جواهم بيطلع من init نفسه (الـ SDK بيمسك DidNotEnable وSyntaxError بس)،
    وده اللي كان بيطّلع "Sentry init failed (auto integrations=True): ImportError" على Cloud.
    بنطلب التكاملين اللي التطبيق محتاجهم (Postgres وRedis) صريحين، ولو أي حاجة فشلت
    التطبيق يكمّل من غير Sentry.
    """
    log = logging.getLogger(__name__)
    try:
        # التكاملين اللي التطبيق بيستخدمهم فعلاً بدل المسح التلقائي (39 تكامل).
        from sentry_sdk.integrations.redis import RedisIntegration
        from sentry_sdk.integrations.sqlalchemy import SqlalchemyIntegration

        sentry_sdk.init(
            dsn=dsn,
            traces_sample_rate=1.0,
            environment=env,
            auto_enabling_integrations=False,
            integrations=[SqlalchemyIntegration(), RedisIntegration()],
        )
    except Exception as e:  # noqa: BLE001
        # النص مش النوع بس: هو اللي بيقول أنهي تكامل/موديول فشل لو رجع تاني
        log.warning("Sentry init failed: %s: %s", type(e).__name__, e)


if sentry_dsn:
    _init_sentry(sentry_dsn, sentry_env)


# فحص «هل في جلسة جديدة؟» بيشتغل في كل rerun. قراءة مباشرة كل مرة معناها رحلة
# لـ Neon مع كل ضغطة زرار، فبنسجل النتيجة دقيقة واحدة بس.
_LATEST_SESSION_TTL_SECONDS = 60.0
_latest_session_cache = {"at": 0.0, "value": None}


def _latest_session_date_cached(db_manager):
    """أحدث جلسة مخزنة، بحد أقصى قراءة واحدة كل دقيقة (ولو القراءة فشلت مش بنسجلها)."""
    now = time.monotonic()
    last = _latest_session_cache["at"]
    if last and now - last < _LATEST_SESSION_TTL_SECONDS:
        return _latest_session_cache["value"]
    try:
        value = db_manager.get_latest_session_date()
    except Exception as e:  # noqa: BLE001
        logging.warning("could not read the latest session date: %s", e)
        return None
    _latest_session_cache["at"] = now
    _latest_session_cache["value"] = value
    return value


def load_historical_data():
    """Load historical data into session state, and re-read it when a new session lands.

    المفتاح هو أحدث جلسة مخزنة: قبل كده الإطار كان بيتقرا مرة واحدة في عمر التاب،
    فتاب مفتوح قبل التحديث كان يفضل يعرض البيانات القديمة لحد ما حد يعمل reload.
    """
    db_manager, _ = get_db_manager()
    latest_session = _latest_session_date_cached(db_manager)
    if (
        "historical_df" in st.session_state
        and st.session_state.get("historical_df_key") == latest_session
    ):
        return
    historical_data = db_manager.load_all_historical_data()
    StateManager.set("historical_df", historical_data)
    st.session_state["historical_df_key"] = latest_session
    logging.info(f"تم تحميل {len(historical_data)} سجل تاريخي في ذاكرة التطبيق.")

    # إضافة معلومات تشخيصية
    if not historical_data.empty:
        logging.info(
            f"نطاق التواريخ: من {historical_data['scrape_date'].min()} إلى {historical_data['scrape_date'].max()}"
        )
        logging.info(f"الآجال المتاحة: {sorted(historical_data['tenor'].unique())}")


def render_section_header(icon: str, title: str, subtitle: str):
    """Render a section header with icon, title, and subtitle."""
    st.markdown(
        f"""
        <div class="section-header">
            <div class="section-icon">{icon}</div>
            <h2 class="section-title">{prepare_arabic_text(title)}</h2>
            <p class="section-subtitle">{prepare_arabic_text(subtitle)}</p>
        </div>
        """,
        unsafe_allow_html=True,
    )


def render_section_divider():
    """Render a decorative section divider."""
    section_divider = """
    <div class="section-divider">
        <div class="divider-line"></div>
        <div class="divider-icon">✦</div>
        <div class="divider-line"></div>
    </div>
    """
    st.markdown(section_divider, unsafe_allow_html=True)


def main():
    """Main application function."""
    try:
        # Configure page
        st.set_page_config(
            layout="wide",
            page_title=prepare_arabic_text("حاسبة أذون الخزانة"),
            page_icon="🏦",
        )
    except Exception as e:
        logging.warning(f"Page config error (non-critical): {str(e)}")
        # Continue without page config if it fails

    # شاشة التغطية أول حاجة تتعرض، قبل أي CSS تقيل
    try:
        render_boot_cover(C.AUTHOR_NAME)
    except Exception as e:  # noqa: BLE001
        logging.warning(f"Boot cover skipped: {e}")

    # Load CSS styles
    try:
        # Load main styles
        css_path = os.path.join(os.path.dirname(__file__), "css", "styles.css")
        if os.path.exists(css_path):
            load_css(css_path)
            load_polish_css(os.path.dirname(css_path))
            load_header_offset_script()
            load_light_theme_css(os.path.dirname(css_path))
            load_auto_dismiss_script()
        else:
            st.warning("styles.css not found.")
    except Exception as e:
        logging.error(f"Error loading CSS files: {str(e)}")

    # Render Home Page (العنوان بيتعرض أول حاجة، قبل أي قراءة تقيلة من القاعدة)
    render_home_page()

    # Load historical data (للأقسام اللي تحت بس: الصفحة الرئيسية مش بتستخدمها)
    try:
        load_historical_data()
    except Exception as e:
        logging.error(f"Error loading historical data: {str(e)}")
        st.error("حدث خطأ في تحميل البيانات التاريخية")
    render_section_divider()

    # Render Primary Yield Calculator
    render_section(
        "🧮",
        "حاسبة العائد الأساسية",
        "حساب العائد على استثمارك في أذون الخزانة",
        render_primary_yield_calculator_fragment,
    )
    render_section_divider()

    # Render Secondary Sale Calculator
    render_section(
        "⚖️",
        "حاسبة البيع الثانوي",
        "حساب قيمة البيع في السوق الثانوي قبل تاريخ الاستحقاق",
        render_secondary_sale_calculator_fragment,
    )
    render_section_divider()

    # Render Portfolio Ledger (محمي بكلمة مرور)
    render_section(
        "📒",
        "محفظتي",
        "سجل أذون الخزانة التي اشتريتها وأرباحها",
        render_portfolio_fragment,
    )
    render_section_divider()

    # Render Historical Data
    render_section(
        "📈",
        "البيانات التاريخية",
        "تتبع أسعار العائد السابقة وتحليل اتجاهات السوق",
        render_historical_data_view,
    )
    render_section_divider()

    # Render Help Page
    render_section(
        "💡",
        "المساعدة والإرشادات",
        "الأسئلة الشائعة وكيفية استخدام التطبيق",
        render_help_page,
    )
    try:
        db_manager, _ = get_db_manager()
        render_secret_admin_panel(db_manager)
    except Exception as e:
        logging.error(f"Error rendering secret admin panel: {str(e)}")
    # لا نريد إظهار خطأ للمستخدم العادي، فقط التسجيل


def render_section(header_icon, header_title, header_subtitle, render_function):
    """Renders a section with error handling."""
    try:
        render_section_header(header_icon, header_title, header_subtitle)
        render_function()
    except Exception as e:
        logging.error(f"Error rendering {header_title}: {str(e)}")
        st.error(f"حدث خطأ في {header_title}")


if __name__ == "__main__":
    main()
