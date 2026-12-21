"""
Home page component for the Treasury Bills Calculator application.
مكون الصفحة الرئيسية لتطبيق حاسبة أذون الخزانة.

This module contains the home page functionality including:
- Display of latest auction data
- Countdown to next auction
- Data update functionality
- Auction results display
"""

import html
import logging
import os
import time
from datetime import date, datetime, timedelta
from typing import Optional

import pandas as pd
import pytz
import streamlit as st
from sqlalchemy import text

import constants as C
import db_refresh
import ledger
import ledger_auth
import update_runner
from db_manager import get_db_manager
from dependency_container import container
from state_manager import StateManager
from tenors import (
    active_tenors,
    auction_day_groups,
    group_label,
    months_label,
    tenor_color,
)
from treasury_core.ports import HistoricalDataStore
from ui import strips, tenor_trend
from utils import (
    counted,
    format_date,
    notify,
    prepare_arabic_text,
    render_button_result,
    render_button_spinner,
)

logger = logging.getLogger(__name__)


def update_data_async(
    force_refresh: bool = False,
    is_force_update: bool = False,
    shown_session: Optional[date] = None,
) -> bool:
    """
    Start the data update in the background (never blocks the page).
    بيبدأ التحديث في الخلفية ويرجع فورًا. لو فيه تحديث شغال بالفعل مبيبدأش واحد تاني.

    فيه نوعين، والاتنين بيتشاركوا نفس الحالة والـ single-flight:
    - التحديث الشامل (لوحة الأدمن): نفس السكريبت القديم update_data.py --force-refresh،
      اللي بيروح لموقع البنك المركزي ويحفظ ويبعت تنبيهات تليجرام.
    - التحديث السريع (الصفحة الرئيسية): قراءة أحدث بيانات محفوظة من القاعدة بس —
      مفيش متصفح ولا موقع ولا تنبيهات ولا كتابة، وبيخلص في ثواني.

    Returns True if a new update started, False if one was already running.
    """
    if is_force_update:
        return update_runner.start(force_refresh=True, kind="full")
    db_adapter = container.get(HistoricalDataStore)
    return update_runner.start_db_refresh(
        lambda: db_refresh.read_latest_snapshot(db_adapter, shown_session)
    )


def _update_result_message(state: dict) -> tuple:
    """(level, text) لرسالة نتيجة التحديث حسب حالة update_runner.

    النص بيوصف اللي حصل فعلًا، مش إن التشغيل نجح وخلاص: السكريبت بيسيب سطر
    "BC_RESULT: ..." في آخر الـ stdout وupdate_runner بيحوله لـ state["result"]،
    فلما مفيش عطاء جديد الرسالة لازم تقول كده بدل "تم جلب أحدث البيانات".
    """
    full = state.get("kind") == "full"
    status = state.get("status")
    result = state.get("result")
    kind_label = "الشامل" if full else "السريع"

    # التحديث السريع: مفيش سكريبت ومفيش موقع، فالكلام عن اللي في القاعدة نفسها.
    if not full:
        detail = state.get("detail") or {}
        latest = detail.get("latest_session")
        # عزل LTR حوالين التاريخ: من غيره المتصفح بيعكس ترتيب الأرقام جوه نص عربي
        latest_txt = f"\u2066{latest}\u2069" if latest else ""
        if status == "success" and result == "db_newer":
            return (
                "success",
                f"تم التحديث السريع: توجد بيانات أحدث في قاعدة البيانات ({latest_txt}) وظهرت الآن",
            )
        if status == "success" and result == "db_same":
            return (
                "success",
                "تم التحديث السريع: لا توجد بيانات أحدث في قاعدة البيانات، "
                f"وآخر عطاء محفوظ {latest_txt}",
            )
        if status == "success" and result == "db_empty":
            return (
                "error",
                "لا توجد عطاءات محفوظة في قاعدة البيانات. استخدم التحديث الشامل "
                "لجلب البيانات من موقع البنك المركزي.",
            )
        if status == "success" and result == "failed":
            return (
                "error",
                "لم يكتمل التحديث السريع. أعد المحاولة (التفاصيل في سجل التطبيق).",
            )
        if status == "timeout":
            return (
                "error",
                "قاعدة البيانات لم تستجب في الوقت المتوقع. أعد المحاولة بعد قليل.",
            )
        if status == "success":
            return ("success", "تم التحديث السريع.")
        logger.error(
            "quick refresh failed (stderr=%s): %s",
            state.get("returncode"),
            (state.get("stderr") or "")[-2000:],
        )
        return (
            "error",
            "تعذّرت القراءة من قاعدة البيانات. أعد المحاولة بعد قليل "
            "(التفاصيل في سجل التطبيق).",
        )

    if status == "success" and result == "failed":
        return (
            "error",
            "لم يكتمل التحديث: انتهى السكربت دون حفظ بيانات (راجع السجل في لوحة الإدارة).",
        )
    if status == "success":
        if result == "new_data":
            return (
                "success",
                f"تم التحديث {kind_label} بنجاح: تم جلب عطاء جديد من موقع البنك المركزي.",
            )
        if result == "no_new_data":
            return (
                "success",
                f"تم التحديث {kind_label}: لا يوجد عطاء جديد على موقع البنك المركزي، "
                "وآخر عطاء في قاعدة البيانات هو الأحدث.",
            )
        if result == "layout_changed":
            # التشغيلة نفسها نجحت (مش فشل حفظ) لكن الصفحة مش مقروءة: نقولها صريحة
            # بدل «تم التحديث بنجاح» اللي كان بيوهم إن في بيانات اتقرت.
            return (
                "warning",
                f"تم التحديث {kind_label} لكن لم تُقرأ النتائج: شكل صفحة نتائج البنك "
                "المركزي تغيّر. أُرسل تنبيه، والبيانات المحفوظة لم تتغيّر.",
            )
        # التشغيل نجح من غير سطر BC_RESULT (خرج مقطوع أو نسخة قديمة من السكريبت): منأكدش حاجة.
        return ("success", f"تم التحديث {kind_label} بنجاح.")
    if status == "timeout":
        return (
            "error",
            "انتهت مهلة التحديث (5 دقائق). قد يكون موقع البنك المركزي بطيئًا، حاول مرة أخرى.",
        )
    # التفاصيل التقنية (traceback) في سجل السيرفر بس، والمستخدم يشوف رسالة قصيرة
    error_msg = (state.get("stderr") or "").strip() or "خطأ غير معروف"
    logger.error(
        "quick update failed (returncode=%s): %s",
        state.get("returncode"),
        error_msg[-2000:],
    )
    return (
        "error",
        "لم يكتمل التحديث من موقع البنك المركزي. أعد المحاولة بعد قليل "
        "(التفاصيل في سجل التطبيق).",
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
        # الدايرة على الزرار اللي بدأ التحديث بس (فيه تحديث واحد شغال في المرة، والاتنين بيتشاركوه)
        render_button_spinner(
            "admin_update_run" if state.get("kind") == "full" else "update_button_real"
        )
        _update_progress_poller()
        return
    run_id = state.get("run_id", 0)
    if "update_seen_run" not in st.session_state:
        # أول فتح للصفحة: نتيجة تحديث قديم مش خبر جديد. بنعتبرها مقروءة.
        st.session_state.update_seen_run = run_id
        return
    if run_id and st.session_state.get("update_seen_run") != run_id:
        st.session_state.update_seen_run = run_id
        _clear_live_caches()
        level, text = _update_result_message(state)
        # لون اسم الزر بعد التحديث: أخضر (فيه جديد) / أبيض (مفيش جديد) / أحمر (فشل). بيفضل 15 ثانية وبيرجع.
        st.session_state["update_label"] = {
            "key": (
                "admin_update_run"
                if state.get("kind") == "full"
                else "update_button_real"
            ),
            "result": (
                "fail"
                if level == "error"
                else (
                    "new" if state.get("result") in ("new_data", "db_newer") else "none"
                )
            ),
            "at": time.time(),
        }
        # overlay: بيظهر فوق الصفحة في مكان ثابت، من غير ما يزحزح أي عنصر. الفشل بيفضل لحد ما يقفله.
        notify(level, text)


@st.cache_data(ttl=60, show_spinner=False)
def _cached_gate_run(_db_adapter, _name: str) -> dict:
    """
    آخر تشغيل للزناد من جدول pipeline_heartbeat (صف واحد بيكتبه scripts/gate_check.py).
    بيرجع {"run_at", "decision", "reason"}، وقيم فاضية لو الجدول لسه مش موجود.
    """
    empty = {"run_at": None, "decision": None, "reason": None}
    engine = getattr(_db_adapter, "engine", None)
    if engine is None:
        return empty
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    "SELECT last_gate_run_at, last_gate_decision, last_gate_reason "
                    "FROM pipeline_heartbeat WHERE id = 1"
                )
            ).fetchone()
    except Exception as e:  # noqa: BLE001
        logger.debug("gate run skipped: %s", type(e).__name__)
        return empty
    if not row:
        return empty
    return {
        "run_at": row[0].isoformat() if row[0] is not None else None,
        "decision": row[1],
        "reason": row[2],
    }


@st.cache_data(ttl=300, show_spinner=False)
def _cached_telegram_status(_db_adapter, _name: str) -> dict:
    """
    حالة تنبيه تليجرام (استعلامات على القاعدة): بتتخزن دقيقة عشان فتح الصفحة ميستناش القاعدة كل مرة.
    state: off | unconfigured | sent | pending | none، ومعاه وقت الإرسال المسجل لو sent.
    """
    db_adapter = _db_adapter
    out = {"state": "none", "sent_at": None}
    try:
        from update_data import AlertManager

        if not C.alerts_enabled():
            out["state"] = "off"
        elif not os.environ.get("TELEGRAM_BOT_TOKEN") or not os.environ.get(
            "TELEGRAM_CHAT_ID"
        ):
            out["state"] = "unconfigured"
        else:
            threshold = float(os.environ.get("ALERTS_THRESHOLD", "0.5"))
            alerts = db_adapter.check_yield_changes(threshold_percent=threshold)
            if alerts:
                engine = getattr(db_adapter, "engine", None)
                manager = AlertManager(engine=engine)
                if all(manager.is_duplicate(a) for a in alerts):
                    out["state"] = "sent"
                    out["sent_at"] = _latest_sent_at(
                        engine, [manager._generate_hash(a) for a in alerts]
                    )
                else:
                    out["state"] = "pending"
    except Exception:
        out = {"state": "none", "sent_at": None}
    return out


def _latest_sent_at(engine, hashes) -> str:
    """أحدث وقت إرسال مسجل لتنبيهات التغيير الحالية (من sent_alerts)، أو None."""
    if engine is None or not hashes:
        return None
    try:
        from sqlalchemy import bindparam

        stmt = text(
            "SELECT sent_at FROM sent_alerts WHERE alert_hash IN :h"
        ).bindparams(bindparam("h", expanding=True))
        with engine.connect() as conn:
            vals = [r[0] for r in conn.execute(stmt, {"h": list(hashes)}) if r[0]]
        return max(vals) if vals else None
    except Exception:
        return None


@st.cache_data(ttl=60, show_spinner=False)
def _cached_strip_rows(_name: str) -> list:
    """صفوف شريط المحفظة بدون أي مبلغ (للكل)، مخزنة دقيقة. لو الدفتر مش متاح: قائمة فاضية."""
    try:
        return ledger.LedgerStore().list_strip_rows(include_amounts=False)
    except Exception as e:  # noqa: BLE001
        logger.warning("portfolio strip skipped: %s", type(e).__name__)
        return []


def _portfolio_strip_rows(unlocked: bool) -> list:
    if not unlocked:
        return _cached_strip_rows("ledger")
    # داخل بالباسورد: قراءة طازة فيها القيمة (مش مخزنة، عشان مبلغ ميتخزنش في كاش مشترك)
    try:
        return ledger.LedgerStore().list_strip_rows(include_amounts=True)
    except Exception as e:  # noqa: BLE001
        logger.warning("portfolio strip skipped: %s", type(e).__name__)
        return []


@st.cache_data(ttl=60, show_spinner=False)
def _cached_latest_data(_db_adapter, _name: str):
    """آخر بيانات للعرض: بتتخزن دقيقة، وبتتمسح أول ما تحديث يبدأ أو يخلص."""
    return _db_adapter.load_latest_data()


def _clear_live_caches() -> None:
    """بيمسح كاشات القراءة من القاعدة، فأي قراءة بعد كده تبقى طازة."""
    _cached_latest_data.clear()
    _cached_all_history.clear()
    _cached_telegram_status.clear()
    _cached_gate_run.clear()
    _cached_strip_rows.clear()


def _clear_caches_on_state_change() -> None:
    """بيمسح الكاشات قبل تحميل بيانات الصفحة أول ما حالة التحديث تتغير (يبدأ/يخلص).

    ليه هنا ومش في render_update_status؟ لأن render_update_status بيتنده بعد ما
    الصفحة تكون حمّلت بياناتها، فاللي بيتعرض في نفس التشغيل بيفضل قديم لحد التشغيل
    اللي بعده. لما المسح يحصل قبل التحميل، البيانات الجديدة بتظهر في نفس التشغيل
    اللي بيطلع فيه كارت النتيجة.
    """
    state = update_runner.get_state()
    sig = (state.get("run_id"), state.get("status"))
    if st.session_state.get("live_read_sig") != sig:
        st.session_state["live_read_sig"] = sig
        _clear_live_caches()


@st.cache_data(ttl=300, show_spinner=False)
def _cached_all_history(_db_adapter, _name: str):
    """كل تاريخ العطاءات لمقارنة العائد بالعطاء السابق (بتتخزن 5 دقايق)."""
    try:
        return _db_adapter.load_all_historical_data()
    except Exception as e:
        logger.warning(f"history load failed ({type(e).__name__}): {e}")
        return pd.DataFrame()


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


def get_next_auction_date(today: datetime, latest_session=None) -> tuple:
    """
    Calculate the next auction date.
    حساب تاريخ العطاء القادم.

    القاعدة واحدة في الموقع والتطبيق والـWorker (api/src/market.ts): العطاء القادم
    هو أول يوم عطاء بعد آخر جلسة مسجّلة، ولو الجلسة الأخيرة النهارده أو بعده يبقى
    العطاء اللي بعده، مهما كانت الساعة. لو مفيش جلسة مسجّلة (None)، النهارده نفسه
    بيتحسب، فالعطاء اللي النهارده بيظهر النهارده.

    السبب: الفحص على يوم الأسبوع لوحده كان بيرجّع النهارده يوم الخميس طول اليوم،
    فالبطاقة كانت بتقول «العطاء القادم: 17/12، اليوم» بعد ما جلسة 17/12 تكون
    مسجّلة ومعروضة تحتها. القاعدة هنا مابتقدرش تتنسى من نقطة نداء: آخر جلسة
    بتتمرر للدالة نفسها.

    Args:
        today: Current moment, in Cairo time.
        latest_session: أحدث جلسة مسجّلة (date)، أو None لو مفيش أي جلسة.

    Returns:
        Tuple of (next_auction_date, day_name)
    """
    today_date = today.date()
    base = today_date
    if latest_session is not None and latest_session >= today_date:
        # الجلسة الأخيرة النهارده أو بعده: العطاء اللي بعدها، مش هي نفسها.
        base = latest_session + timedelta(days=1)
    days_to_thursday = (3 - base.weekday() + 7) % 7
    days_to_sunday = (6 - base.weekday() + 7) % 7
    thursday_date = base + timedelta(days=days_to_thursday)
    sunday_date = base + timedelta(days=days_to_sunday)
    offset = (
        thursday_date if thursday_date < sunday_date else sunday_date
    ) - today_date
    target = _shift_days(today, offset.days)
    return (target, "الخميس") if thursday_date < sunday_date else (target, "الأحد")


def _auction_header_html(day_title: str, session_date_str: str, pills_html: str) -> str:
    """رأس يوم العطاء كـHTML.

    أي نص جاي من القاعدة (تاريخ الجلسة) بيتعمله escape عند نقطة الحقن، مش عند
    القراءة: صف واحد فيه وسوم مكتوبة ماينفعش يتحول لسكربت في الصفحة.
    """
    return f"""
        <div class="auction-title-container">
            <div class="auction-day-heading auction-day-heading--framed"><span class="auction-day-emoji" aria-hidden="true"><svg viewBox="0 0 24 24" width="1em" height="1em"><rect x="2.5" y="4" width="19" height="17.5" rx="3.5" fill="#ffffff" stroke="#cbd5e1"></rect><path d="M2.5 10V7.5A3.5 3.5 0 0 1 6 4h12a3.5 3.5 0 0 1 3.5 3.5V10z" fill="#ef4444"></path><rect x="7" y="2" width="2.4" height="4.8" rx="1.2" fill="#1e3a8a"></rect><rect x="14.6" y="2" width="2.4" height="4.8" rx="1.2" fill="#1e3a8a"></rect><g fill="#2563eb"><rect x="6.2" y="12.4" width="3" height="2.6" rx=".8"></rect><rect x="10.5" y="12.4" width="3" height="2.6" rx=".8"></rect><rect x="14.8" y="12.4" width="3" height="2.6" rx=".8"></rect><rect x="6.2" y="16.6" width="3" height="2.6" rx=".8"></rect><rect x="10.5" y="16.6" width="3" height="2.6" rx=".8"></rect></g><rect x="14.8" y="16.6" width="3" height="2.6" rx=".8" fill="#f59e0b"></rect></svg></span> <span class="auction-day-text">{html.escape(str(day_title))}</span><span class="auction-day-text auction-day-date">{html.escape(str(session_date_str))}</span></div>
            <div class="auction-tenor-pills">{pills_html}</div>
        </div>
    """


def display_auction_results(
    title: str,
    info: str,
    df: pd.DataFrame,
    expected_tenors: list,
    hist_df: Optional[pd.DataFrame] = None,
):
    """
    Display auction results in a formatted way.
    عرض نتائج العطاء بتنسيق منظم.

    Args:
        title: Title for the auction results
        info: Information about the auction
        df: DataFrame containing auction data
        expected_tenors: List of expected tenors
        hist_df: كل تاريخ العطاءات لمقارنة العائد بالعطاء السابق
    """
    session_date_str = prepare_arabic_text("تاريخ غير محدد")
    filtered_df = pd.DataFrame()
    if not df.empty and C.TENOR_COLUMN_NAME in df.columns:
        filtered_df = df[df[C.TENOR_COLUMN_NAME].isin(expected_tenors)]
        if not filtered_df.empty:
            session_date_str = str(filtered_df[C.SESSION_DATE_COLUMN_NAME].iloc[0])

    # رأس يوم العطاء: اسم اليوم والتاريخ، وتحته بادج لكل أجل بلون بطاقته
    # النقطة بتاخد لون الأجل من نفس مصدر ألوان البطاقة والرسم (tenors.py)،
    # فمفيش نقطة بيضاء جوه إطار وردي.
    tenor_style_map = {
        91: ("yellow", tenor_color(91)),
        182: ("blue", tenor_color(182)),
        273: ("purple", tenor_color(273)),
        364: ("white", tenor_color(364)),
    }
    tenor_pill_map = {
        91: ("auction-tenor-pill--yellow", tenor_color(91)),
        182: ("auction-tenor-pill--blue", tenor_color(182)),
        273: ("auction-tenor-pill--purple", tenor_color(273)),
        364: ("auction-tenor-pill--white", tenor_color(364)),
    }
    day_title = prepare_arabic_text(title)
    # البادجات بنفس ترتيب الكروت، فكل بادج بيقعد فوق كارته في نفس الشبكة
    pills_html = "".join(
        "<span class='auction-tenor-pill {}'>"
        "<span class='auction-tenor-pill-dot'><i class='tenor-dot' style='background:{}'></i></span> {} · {}</span>".format(
            tenor_pill_map.get(t, ("auction-tenor-pill--white", tenor_color(364)))[0],
            tenor_pill_map.get(t, ("auction-tenor-pill--white", tenor_color(364)))[1],
            months_label(t),
            counted(t, "day"),
        )
        for t in expected_tenors
    )
    st.markdown(
        _auction_header_html(day_title, session_date_str, pills_html),
        unsafe_allow_html=True,
    )
    # A default map for any other tenors that might be added
    default_color_map = {
        0: ("default", tenor_color(0)),
        1: ("blue", tenor_color(1)),
        2: ("green", tenor_color(2)),
        3: ("purple", tenor_color(3)),
    }

    changes = tenor_trend.change_vs_previous(filtered_df, hist_df)

    tenor_cards_html = "<div class='tenor-cards-container'>"
    for i, tenor in enumerate(expected_tenors):
        # ١١: الأجل اتقال مرتين في نفس المساحة - البادج فوق البطاقة
        # («٦ أشهر · ١٨٢ يومًا») ومتن البطاقة («أجل ١٨٢ يومًا»). البادج هو
        # اللي فوق كارته بالظبط، فالمدة بتتقال هناك مرة واحدة.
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
            f"<div class='tenor-card-icon'><i class='tenor-dot tenor-dot--lg' "
            f"style='background:{icon}'></i></div>"
            f"<div class='tenor-card-value'>{value}</div>"
            f"{tenor_trend.change_line_html(changes.get(tenor))}"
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
        logger.warning(f"DB ping failed ({name}): {type(e).__name__}")
        return False


def db_status() -> tuple:
    """(state, name): ok | fallback (SQLite بدل PostgreSQL) | bad (غير متصلة) | unknown."""
    try:
        manager, db_name = get_db_manager()
        if not _db_is_connected(manager, db_name):
            return "bad", db_name
        if db_name == "SQLite" and os.environ.get("POSTGRES_URI"):
            return "fallback", db_name
        return "ok", db_name
    except Exception as e:
        logger.warning(f"DB status skipped: {str(e)}")
        return "unknown", ""


def render_home_page():
    """
    Render the home page with latest data and upcoming auctions.
    عرض الصفحة الرئيسية مع أحدث البيانات والعطاءات القادمة.
    """
    # العنوان أول حاجة تتعرض: قبل أي قراءة من قاعدة البيانات، عشان الشاشة تبان فورًا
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

    # Load data from database
    # لو حالة التحديث اتغيرت (بدأ أو خلص)، الكاشات بتتمسح الأول عشان البيانات تتحمّل طازة
    _clear_caches_on_state_change()
    db_adapter = container.get(HistoricalDataStore)
    data_df, last_update = _cached_latest_data(db_adapter, type(db_adapter).__name__)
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

    # آخر جلسة مسجّلة بتتاخد من التاريخ كله (نفس اللي بيتعرض تحت) ومش من بطاقة
    # «آخر بيانات» لوحدها: البطاقة دي كاش دقيقة، ولو الجلسة الجديدة دخلت بعد الكاش
    # البطاقة تفضل على اليوم اللي فات والنتيجة تبان كأن مفيش عطاء النهارده.
    # آخر جلسة محفوظة بتتقرا مرة واحدة، وبتستخدم كمان في عنصر «آخر تشغيل»:
    # يوم عطاء يعدّي من غير جلسة جديدة = خلل، مش سوق واقف.
    latest_session_date = None
    history_df = _cached_all_history(db_adapter, type(db_adapter).__name__)
    for frame in (data_df, history_df):
        if frame is None or frame.empty or C.SESSION_DATE_COLUMN_NAME not in frame:
            continue
        stamp = pd.to_datetime(
            frame[C.SESSION_DATE_COLUMN_NAME], format="%d/%m/%Y", errors="coerce"
        ).max()
        if pd.notna(stamp) and (
            latest_session_date is None or stamp.date() > latest_session_date
        ):
            latest_session_date = stamp.date()

    next_auction_dt, next_auction_day = get_next_auction_date(
        now_cairo, latest_session_date
    )

    # تحذير لو البيانات المعروضة قديمة (أكتر من 3 أيام). العطاءات أحد وخميس بس، فأكبر فجوة
    # طبيعية 3 أيام (خميس → أحد). بيظهر كعنصر برتقالي في الشريط لما يكون صحيح بس.
    stale_date, stale_days = None, 0
    if last_update_dt:
        stale_days = (now_cairo.date() - last_update_dt.date()).days
        stale_date = format_date(last_update_dt)

    tg = _cached_telegram_status(db_adapter, type(db_adapter).__name__)
    gate_run = _cached_gate_run(db_adapter, type(db_adapter).__name__)
    db_state, db_name = db_status()
    days_to_auction = (next_auction_dt.date() - now_cairo.date()).days

    general = strips.general_items(
        telegram_state=tg["state"],
        telegram_sent_at=tg["sent_at"],
        next_auction_day=next_auction_day,
        next_auction_date=format_date(next_auction_dt),
        days_to_auction=days_to_auction,
        db_state=db_state,
        db_name=db_name,
        stale_date=stale_date,
        stale_days=stale_days,
        gate_run_at=gate_run["run_at"],
        gate_decision=gate_run["decision"],
        gate_reason=gate_run["reason"],
        last_session_date=latest_session_date,
        now=now_cairo,
    )
    unlocked = ledger_auth.is_authenticated()
    portfolio = strips.portfolio_items(
        _portfolio_strip_rows(unlocked), now_cairo.date(), unlocked
    )
    st.markdown(
        strips.strip_html(general, general=True)
        + strips.strip_html(portfolio, label="محفظتي"),
        unsafe_allow_html=True,
    )

    # زر التحديث السريع (أصغر: 44×150، نفس الحجم في كل الحالات)
    update_btn_clicked = st.button(
        "تحديث سريع ⚡",
        key="update_button_real",
        width="content",
    )
    if update_btn_clicked:
        # السريع: قراءة من القاعدة بس (مفيش متصفح ولا موقع ولا تنبيهات)، وبيخلص في ثواني.
        # بنبعت تاريخ الجلسة المعروض عشان الرسالة تقول إذا كان فيه أحدث في القاعدة ولا لأ.
        update_data_async(shown_session=latest_session_date)
        st.rerun()

    # كل عناصر حالة التحديث (الدايرة، المتابعة، لون الاسم، الرسالة) جوه حاوية ثابتة ومخفية:
    # لو ظهرت أو اختفت عناصر منفردة هنا وقت التحديث، كل اللي تحتها بيتزحزح خانة وStreamlit
    # بيمسحه ويرسمه تاني، فالصفحة والزرار كانوا بيتحركوا لفوق وتحت.
    with st.container(key="update_status_slot"):
        render_update_status()
        # بعد render_update_status عشان نتيجة التحديث اللي لسه خالصة تلوّن الزر في نفس الدورة
        if not update_runner.is_running():
            render_button_result(st.session_state.get("update_label"))

    # Display auction results
    # الآجال بتتحدد من البيانات نفسها، فأي أجل جديد بينزل بيظهر تلقائيًا
    _thu, _sun = auction_day_groups(active_tenors(data_df))
    _hist = (
        _cached_all_history(db_adapter, type(db_adapter).__name__)
        if (_thu or _sun)
        else None
    )
    if _thu:
        display_auction_results("عطاء الخميس", group_label(_thu), data_df, _thu, _hist)
    if _sun:
        display_auction_results("عطاء الأحد", group_label(_sun), data_df, _sun, _hist)

    # زر موقع البنك المركزي بعد كروت العطاء: أول رقم عائد يبقى فوقه في أول شاشة
    st.markdown(
        """
        <div class='centered-container'>
            <a href="https://www.cbe.org.eg/ar/auctions/egp-t-bills" target="_blank">
                <button class="cbe-link-btn">الانتقال إلى موقع البنك المركزي: عطاءات أذون الخزانة 🌐</button>
            </a>
        </div>
        """,
        unsafe_allow_html=True,
    )
