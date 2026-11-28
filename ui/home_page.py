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
from utils import prepare_arabic_text
from state_manager import StateManager
from dependency_container import container
from treasury_core.ports import HistoricalDataStore
from db_manager import get_db_manager
from sqlalchemy import text
import constants as C
from tenors import active_tenors, auction_day_groups, group_label
import logging
import subprocess
import sys
from pathlib import Path


def update_data_async(force_refresh: bool = False, is_force_update: bool = False):
    """
    Run data update script asynchronously.
    تشغيل سكريبت تحديث البيانات بشكل غير متزامن.

    Args:
        force_refresh: Whether to force refresh and bypass cache
        is_force_update: Whether this is a force update button click
    """
    st.session_state.update_status = "updating"

    if is_force_update:
        st.session_state.update_message = (
            "🚀 جاري التحديث الشامل من موقع البنك المركزي (مع تجاهل الكاش)..."
        )
    else:
        st.session_state.update_message = (
            "🔄 جاري التحديث السريع من موقع البنك المركزي..."
        )

    try:
        base_dir = Path(__file__).resolve().parent.parent
        update_script = str(base_dir / "update_data.py")

        # Prepare command with force refresh flag if needed
        cmd = [sys.executable, update_script]
        if force_refresh:
            cmd.append("--force-refresh")

        # Run script and capture output
        result = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            # 5 دقائق: السكربت نفسه بيسمح بـ180 ثانية لجلب البيانات، وزيادة لتشغيل بايثون
            timeout=300,
        )

        if result.returncode == 0:
            st.session_state.update_status = "success"
            if is_force_update:
                st.session_state.update_message = "✅ تم التحديث الشامل بنجاح - تم جلب أحدث البيانات من موقع البنك المركزي"
            else:
                st.session_state.update_message = (
                    "✅ تم التحديث السريع بنجاح - البيانات محدثة من موقع البنك المركزي"
                )
        else:
            st.session_state.update_status = "failed"
            error_msg = result.stderr if result.stderr else "خطأ غير معروف"
            st.session_state.update_message = (
                f"❌ فشل التحديث من موقع البنك المركزي\n\nتفاصيل الخطأ:\n{error_msg}"
            )

    except subprocess.TimeoutExpired:
        st.session_state.update_status = "failed"
        st.session_state.update_message = "⏰ انتهت مهلة التحديث (5 دقائق) - قد يكون موقع البنك المركزي بطيئًا، حاول مرة أخرى"
    except Exception as e:
        st.session_state.update_status = "failed"
        error_details = str(e)
        st.session_state.update_message = (
            f"❌ فشل التحديث من موقع البنك المركزي\n\nتفاصيل الخطأ:\n{error_details}"
        )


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
    except Exception:
        pass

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
        with st.spinner("🔄 جاري التحديث السريع..."):
            progress = st.progress(0, text="جاري تحديث البيانات...")
            for i in range(1, 101, 10):
                import time

                time.sleep(0.08)
                progress.progress(i, text=f"جاري تحديث البيانات... {i}%")
            update_data_async(force_refresh=True, is_force_update=False)
            progress.progress(100, text="تم التحديث!")
            st.rerun()

    # زر الانتقال إلى موقع البنك المركزي (بلون داكن وتفاعل hover)
    st.markdown(
        """
        </style>
        <div class='centered-container'>
            <a href="https://www.cbe.org.eg/ar/auctions/egp-t-bills" target="_blank">
                <button class="cbe-link-btn">🌐 الانتقال إلى موقع البنك المركزي - عطاءات أذون الخزانة</button>
            </a>
        </div>
        """,
        unsafe_allow_html=True,
    )

    # Display update status messages with better styling
    if st.session_state.get("update_status") == "updating":
        with st.container():
            st.info(st.session_state.get("update_message", "جاري التحديث..."))
    elif st.session_state.get("update_status") == "success":
        with st.container():
            st.success(st.session_state.get("update_message", "اكتمل التحديث!"))
        # Clear status after a short delay
        st.session_state.update_status = None
    elif st.session_state.get("update_status") == "failed":
        with st.container():
            st.error(st.session_state.get("update_message", "فشل التحديث."))
        # Clear status after a short delay
        st.session_state.update_status = None

    # Display auction results
    # الآجال بتتحدد من البيانات نفسها، فأي أجل جديد بينزل بيظهر تلقائيًا
    _thu, _sun = auction_day_groups(active_tenors(data_df))
    if _thu:
        display_auction_results("عطاء الخميس", group_label(_thu), data_df, _thu)
    if _sun:
        display_auction_results("عطاء الأحد", group_label(_sun), data_df, _sun)
