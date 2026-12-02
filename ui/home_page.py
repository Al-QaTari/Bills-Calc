"""
Home page component for the Treasury Bills Calculator application.
مكون الصفحة الرئيسية لتطبيق حاسبة أذون الخزانة.

This module contains the home page functionality including:
- Display of latest auction data
- Countdown to next auction
- Data update functionality
- Auction results display
"""

import os
import streamlit as st
import pandas as pd
import pytz
from datetime import datetime, timedelta
from html import escape
from utils import notify, prepare_arabic_text
from state_manager import StateManager
from dependency_container import container
from treasury_core.ports import HistoricalDataStore
from db_manager import get_db_manager
from sqlalchemy import text
import constants as C
from tenors import active_tenors, auction_day_groups, group_label
import logging
import update_runner

logger = logging.getLogger(__name__)


def update_data_async(
    force_refresh: bool = False, is_force_update: bool = False
) -> bool:
    """
    Start the data update in the background (never blocks the page).
    بيبدأ التحديث في الخلفية ويرجع فورًا. لو فيه تحديث شغال بالفعل مبيبدأش واحد تاني.

    Returns True if a new update started, False if one was already running.
    """
    return update_runner.start(
        force_refresh=force_refresh, kind="full" if is_force_update else "quick"
    )


def _update_result_message(state: dict) -> tuple:
    """(level, text) لرسالة نتيجة التحديث حسب حالة update_runner."""
    full = state.get("kind") == "full"
    status = state.get("status")
    if status == "success":
        if full:
            return (
                "success",
                "✅ تم التحديث الشامل بنجاح - تم جلب أحدث البيانات من موقع البنك المركزي",
            )
        return (
            "success",
            "✅ تم التحديث السريع بنجاح - البيانات محدثة من موقع البنك المركزي",
        )
    if status == "timeout":
        return (
            "error",
            "⏰ انتهت مهلة التحديث (5 دقائق) - قد يكون موقع البنك المركزي بطيئًا، حاول مرة أخرى",
        )
    error_msg = (state.get("stderr") or "").strip() or "خطأ غير معروف"
    return (
        "error",
        f"❌ فشل التحديث من موقع البنك المركزي\n\nتفاصيل الخطأ:\n{error_msg}",
    )


@st.fragment(run_every=2)
def _update_progress_poller():
    """
    بيراجع حالة التحديث الشغال كل ثانيتين من غير ما يعرض أي حاجة (مفيش مؤشر تحميل ظاهر)
    وبدون ما يوقف باقي الصفحة. أول ما التحديث يخلص بيعمل إعادة تشغيل كاملة عشان البيانات
    الجديدة والنتيجة تظهر.
    """
    if not update_runner.is_running():
        st.rerun()


def render_update_status() -> None:
    """يعرض التحديث الشغال، أو نتيجة آخر تحديث مرة واحدة لكل جلسة."""
    state = update_runner.get_state()
    if state["status"] == "running":
        _update_progress_poller()
        return
    run_id = state.get("run_id", 0)
    if "update_seen_run" not in st.session_state:
        # أول فتح للصفحة: نتيجة تحديث قديم مش خبر جديد. بنعتبرها مقروءة.
        st.session_state.update_seen_run = run_id
        return
    if run_id and st.session_state.get("update_seen_run") != run_id:
        st.session_state.update_seen_run = run_id
        level, text = _update_result_message(state)
        # overlay: بيظهر فوق الصفحة في مكان ثابت، من غير ما يزحزح أي عنصر. الفشل بيفضل لحد ما يقفله.
        notify(level, text)


def _shift_days(dt: datetime, days: int) -> datetime:
    """
    إضافة أيام لتاريخ مع الحفاظ على الساعة كما هي بتوقيت القاهرة.
    لو التاريخ فيه tzinfo (pytz) بنعيد حساب الـ offset (UTC+2 / UTC+3) للتاريخ الجديد،
    عشان تغيير الساعة الصيفية ما يزحزحش النتيجة.
    """
    shifted = dt + timedelta(days=days)
    zone = getattr(dt.tzinfo, "zone", None)
    if zone:
        return pytz.timezone(zone).localize(shifted.replace(tzinfo=None))
    return shifted


def get_next_auction_date(today: datetime) -> tuple:
    """
    Calculate the next auction date.
    حساب تاريخ العطاء القادم.

    Args:
        today: Current date

    Returns:
        Tuple of (next_auction_date, day_name)
    """
    days_to_thursday = (3 - today.weekday() + 7) % 7
    days_to_sunday = (6 - today.weekday() + 7) % 7
    next_thursday = _shift_days(today, days_to_thursday)
    next_sunday = _shift_days(today, days_to_sunday)
    return (
        (next_thursday, "الخميس")
        if next_thursday.date() < next_sunday.date()
        else (next_sunday, "الأحد")
    )


def format_countdown(time_delta: timedelta) -> str:
    """
    Format countdown time in Arabic.
    تنسيق الوقت المتبقي باللغة العربية.

    Args:
        time_delta: Time difference

    Returns:
        Formatted countdown string
    """
    parts = []
    days = time_delta.days
    hours = time_delta.seconds // 3600
    minutes = (time_delta.seconds % 3600) // 60
    if days > 0:
        parts.append(f"{days} يوم")
    if hours > 0:
        parts.append(f"{hours} ساعة")
    if minutes > 0 and not parts:
        parts.append(f"{minutes} دقيقة")
    return " و ".join(parts) if parts else "قريباً جداً"


def display_auction_results(
    title: str, info: str, df: pd.DataFrame, expected_tenors: list
):
    """
    Display auction results in a formatted way.
    عرض نتائج العطاء بتنسيق منظم.

    Args:
        title: Title for the auction results
        info: Information about the auction
        df: DataFrame containing auction data
        expected_tenors: List of expected tenors
    """
    session_date_str = prepare_arabic_text("تاريخ غير محدد")
    filtered_df = pd.DataFrame()
    if not df.empty and C.TENOR_COLUMN_NAME in df.columns:
        filtered_df = df[df[C.TENOR_COLUMN_NAME].isin(expected_tenors)]
        if not filtered_df.empty:
            session_date_str = str(filtered_df[C.SESSION_DATE_COLUMN_NAME].iloc[0])

    st.markdown(
        f'<div class="auction-title-container"><span class="auction-title-span">📊 {prepare_arabic_text(f"{title} - {session_date_str}")}</span></div>',
        unsafe_allow_html=True,
    )
    st.markdown(
        f'<div class="auction-info-container">🗓️ {prepare_arabic_text(info)}<span class="auction-info-note">للشراء يتطلب التواجد في البنك قبل الساعة 10 صباحًا في يوم العطاء.</span></div>',
        unsafe_allow_html=True,
    )

    tenor_style_map = {
        91: ("yellow", "🟡"),
        182: ("blue", "🔵"),
        273: ("purple", "🟣"),
        364: ("white", "⚪️"),
    }
    # A default map for any other tenors that might be added
    default_color_map = {
        0: ("default", "🟢"),
        1: ("blue", "🔵"),
        2: ("green", "🟡"),
        3: ("purple", "🟣"),
    }

    tenor_cards_html = "<div class='tenor-cards-container'>"
    for i, tenor in enumerate(expected_tenors):
        label = prepare_arabic_text(f"أجل {tenor} يوم")
        tenor_data = (
            filtered_df[filtered_df[C.TENOR_COLUMN_NAME] == tenor]
            if not filtered_df.empty
            else pd.DataFrame()
        )
        value = (
            f"{tenor_data[C.YIELD_COLUMN_NAME].iloc[0]:.3f}%"
            if not tenor_data.empty
            else prepare_arabic_text("غير متاح")
        )

        if tenor in tenor_style_map:
            color_name, icon = tenor_style_map[tenor]
        else:
            color_name, icon = default_color_map.get(
                i % len(default_color_map), ("default", "🟢")
            )

        tenor_cards_html += (
            f"<div class='tenor-card tenor-card--{color_name}'>"
            f"<div class='tenor-card-icon'>{icon}</div>"
            f"<div class='tenor-card-label'>{label}</div>"
            f"<div class='tenor-card-value'>{value}</div>"
            f"</div>"
        )
    tenor_cards_html += "</div>"
    st.markdown(tenor_cards_html, unsafe_allow_html=True)


@st.cache_data(ttl=60, show_spinner=False)
def _db_is_connected(_manager, name: str) -> bool:
    """اختبار اتصال خفيف (SELECT 1)، بيتكرر كل دقيقة بس."""
    try:
        with _manager.engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        return True
    except Exception as e:
        logging.warning(f"DB ping failed ({name}): {type(e).__name__}")
        return False


def render_db_indicator():
    """مؤشر القاعدة: PostgreSQL أو SQLite + لون الحالة، بموضع ثابت من غير ما يأثر على تخطيط الصفحة."""
    try:
        manager, db_name = get_db_manager()
        if not _db_is_connected(manager, db_name):
            css_class, label, tip = "db-bad", db_name, f"{db_name}: غير متصلة"
        elif db_name == "SQLite" and os.environ.get("POSTGRES_URI"):
            css_class, label = "db-warn", "SQLite"
            tip = "PostgreSQL مش متاحة، البيانات جاية من SQLite الاحتياطية"
        else:
            css_class, label, tip = (
                "db-ok",
                db_name,
                f"البيانات جاية من {db_name} (متصلة)",
            )
        st.markdown(
            f'<div class="db-indicator {css_class}" title="{tip}" dir="ltr">'
            f'<span class="db-dot"></span><bdi>{label}</bdi></div>',
            unsafe_allow_html=True,
        )
    except Exception as e:
        logging.warning(f"DB indicator skipped: {str(e)}")


def render_home_page():
    """
    Render the home page with latest data and upcoming auctions.
    عرض الصفحة الرئيسية مع أحدث البيانات والعطاءات القادمة.
    """
    # Load data from database
    db_adapter = container.get(HistoricalDataStore)
    data_df, last_update = db_adapter.load_latest_data()
    StateManager.set("df_data", data_df)
    last_update_date, last_update_time = (
        last_update if last_update else ("البيانات الأولية", None)
    )

    # Parse last update date
    last_update_dt = None
    try:
        if last_update_date and last_update_date != "البيانات الأولية":
            last_update_dt = datetime.strptime(last_update_date, "%Y-%m-%d")
    except Exception as e:
        logger.debug(f"تعذر قراءة تاريخ آخر تحديث: {e}")

    # Calculate next auction date
    now_cairo = datetime.now(pytz.timezone(C.TIMEZONE))
    # تعريف المتغيرين قبل استخدامهما
    next_auction_dt, next_auction_day = get_next_auction_date(now_cairo)

    # لو النهارده يوم عطاء (خميس/أحد) وبيانات عطاء النهارده دخلت قاعدة البيانات
    # بالفعل، البطاقة تنقل للعطاء اللي بعده فورًا بدل ما تستنى لحد نص الليل
    if now_cairo.weekday() in (3, 6) and not data_df.empty:
        latest_session = pd.to_datetime(
            data_df[C.SESSION_DATE_COLUMN_NAME], format="%d/%m/%Y", errors="coerce"
        ).max()
        if pd.notna(latest_session) and latest_session.date() >= now_cairo.date():
            next_auction_dt, next_auction_day = get_next_auction_date(
                _shift_days(now_cairo, 1)
            )

    # تحذير لو البيانات المعروضة قديمة. العطاءات أحد وخميس بس، فأكبر فجوة طبيعية
    # 3 أيام (خميس → أحد)؛ التحذير يظهر بعدها عشان منبّهش في الأيام العادية.
    # بيتعرض جوه بطاقة العطاء القادم (مكان رسالة "يمكنك تحديث البيانات الآن" القديمة)
    stale_msg = ""
    if last_update_dt:
        days_since = (now_cairo.date() - last_update_dt.date()).days
        if days_since > 3:
            stale_msg = (
                f"ℹ️ البيانات المعروضة آخر تحديث لها {last_update_date} (منذ {days_since} يوم) "
                "- اضغط «تحديث سريع» لجلب أحدث النتائج."
            )

    # حالة تنبيه تليجرام لأحدث تغيير في العائد: بتقرأ نفس جدول sent_alerts اللي
    # بيسجّل فيه update_data.py بعد ما تليجرام يقبل الرسالة، ونفس دالة اكتشاف
    # التغيير، فاللي يظهر هنا هو بالظبط حالة التنبيه الحقيقية
    telegram_msg = ""
    try:
        from update_data import AlertManager

        if os.environ.get("ALERTS_ENABLED", "true").lower() != "true":
            telegram_msg = (
                "🚫 تنبيهات تليجرام معطلة من الإعدادات (ALERTS_ENABLED=false)."
            )
        elif not os.environ.get("TELEGRAM_BOT_TOKEN") or not os.environ.get(
            "TELEGRAM_CHAT_ID"
        ):
            telegram_msg = (
                "⚠️ تنبيهات تليجرام مش مضبوطة في التطبيق "
                "(التوكن أو الـChat ID ناقص)."
            )
        else:
            threshold = float(os.environ.get("ALERTS_THRESHOLD", "0.5"))
            alerts = db_adapter.check_yield_changes(threshold_percent=threshold)
            if alerts:
                manager = AlertManager(engine=getattr(db_adapter, "engine", None))
                if all(manager.is_duplicate(a) for a in alerts):
                    telegram_msg = "✅ تم إرسال تنبيه تليجرام بأحدث تغيير في العائد."
                else:
                    telegram_msg = (
                        "🔔 فيه تغيير في العائد لسه ماتبعتش تنبيهه "
                        "- اضغط «تحديث سريع»."
                    )
    except Exception:
        telegram_msg = ""

    # Update button logic - Always allow updates

    # Display main header
    # ملاحظة: تنسيق .light-hero-card أصبح في styles.css
    st.markdown(
        f"""
        <a id="top"></a>
        <div class="light-hero-card">
            <span class="hero-icon">🏦</span>
            <h1>{prepare_arabic_text(C.APP_TITLE)}</h1>
            <p>{prepare_arabic_text(C.APP_HEADER)}</p>
            <div class="author-info">صُمم بواسطة <span>{C.AUTHOR_NAME}</span></div>
        </div>
        """,
        unsafe_allow_html=True,
    )

    # Calculate and display countdown
    # الفرق بالساعة على الحائط (بدون tzinfo) عشان تغيير DST بين النهارده والعطاء
    # ما يخليش العداد يزيد أو ينقص ساعة
    time_to_auction = next_auction_dt.replace(tzinfo=None) - now_cairo.replace(
        tzinfo=None
    )
    countdown_str = format_countdown(time_to_auction)

    # بطاقة العطاء القادم: رسالة التحذير بتظهر فيها بس لو البيانات قديمة،
    # وتحتها سطر حالة تنبيه تليجرام لو فيه ما يُقال
    card_color = "update-message info"
    card_msg_html = ""
    for _msg in (stale_msg, telegram_msg):
        if _msg:
            card_msg_html += f"<div class='card-msg'>{escape(_msg)}</div>"

    auction_card = f"""
    <div class='card {card_color}'>
        <div class='next-auction-date-beauty'>
            <span>
                العطاء القادم: {next_auction_day} {next_auction_dt.strftime('%Y-%m-%d')}
            </span>
        </div>
        <div class='blinking-text countdown-remaining'>⏰ متبقي: {countdown_str}</div>
        {card_msg_html}
    </div>
    """
    st.markdown(auction_card, unsafe_allow_html=True)

    # زر التحديث السريع مع بروجريس تفاعلي
    update_btn_clicked = st.button(
        "🔄 تحديث سريع",
        key="update_button_real",
        width="stretch",
        help="جلب أحدث البيانات من موقع البنك المركزي",
    )
    # مؤشر القاعدة جنب الزر (مش بياخد مكان في الصفحة)
    render_db_indicator()
    if update_btn_clicked:
        # بيبدأ في الخلفية ويرجع فورًا: الصفحة متتوقفش، والتقدم بيظهر تحت (render_update_status)
        update_data_async(force_refresh=True, is_force_update=False)
        st.rerun()

    # زر الانتقال إلى موقع البنك المركزي (بلون داكن وتفاعل hover)
    st.markdown(
        """
        <div class='centered-container'>
            <a href="https://www.cbe.org.eg/ar/auctions/egp-t-bills" target="_blank">
                <button class="cbe-link-btn">🌐 الانتقال إلى موقع البنك المركزي - عطاءات أذون الخزانة</button>
            </a>
        </div>
        """,
        unsafe_allow_html=True,
    )

    render_update_status()

    # Display auction results
    # الآجال بتتحدد من البيانات نفسها، فأي أجل جديد بينزل بيظهر تلقائيًا
    _thu, _sun = auction_day_groups(active_tenors(data_df))
    if _thu:
        display_auction_results("عطاء الخميس", group_label(_thu), data_df, _thu)
    if _sun:
        display_auction_results("عطاء الأحد", group_label(_sun), data_df, _sun)
