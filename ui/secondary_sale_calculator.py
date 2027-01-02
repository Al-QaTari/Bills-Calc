"""
Streamlit UI module for the Secondary Sale Calculator.

This module provides the user interface to analyze the secondary market sale
of treasury bills, calculating potential profits or losses based on various inputs.
"""

import logging
from datetime import datetime, timedelta

import pytz
import streamlit as st

import constants as C
from factories import InputModelFactory
from state_manager import Repository, StateManager
from tenors import active_tenors, calc_days
from treasury_core.calculations import analyze_secondary_sale
from treasury_core.models import SecondarySaleResult
from ui.portfolio import render_sale_to_ledger
from ui.primary_yield_calculator import render_face_value_input
from utils import (
    counted,
    format_currency,
    isolate_ltr,
    notify,
    prepare_arabic_text,
    validate_face_value,
)

logger = logging.getLogger(__name__)

# Initialize a repository to persist secondary sale results in the session state
secondary_results_repo = Repository[SecondarySaleResult]("secondary_sale")


def _value_class(amount) -> str:
    """كلاس لون الرقم نفسه حسب إشارته: أحمر للخسارة، أخضر للربح، من غير لون عند الصفر.

    اللون على نص الرقم مش على الكارت: الكارت بيفضل زي ما هو، فالخسارة بتتقري من
    الرقم نفسه بدل ما تبان زي كارت ربح.
    """
    try:
        value = float(amount)
    except (TypeError, ValueError):
        return ""
    # الصفر هو اللي بيتكتب على الشاشة «0.00 جنيه»: أي رقم أصغر من نصف قرش
    # بيتعرض صفر، فمايتلوّنش أخضر ولا أحمر. من غير الحد ده كان صافي 0.0001
    # جنيه يطلع كارت ربح أخضر على رقم مكتوب صفر.
    if value < -0.005:
        return " value-loss"
    if value > 0.005:
        return " value-profit"
    return ""


def maturity_date_for(sale_date, remaining_days):
    """تاريخ الاستحقاق = تاريخ البيع + الأيام المتبقية، تقويم زي ما البنك المركزي بينشر.

    مفيش إزاحة لأول يوم عمل: البنك المركزي بينشر استحقاقات بتقع في عطلات، والآجال
    من مضاعفات 7 فالإصدار بيستقر في يوم عمل. لو وقع في عطلة، التحصيل بيبقى أول يوم
    عمل - وده بيظهر كسطر تحت الكروت مش تعديل للتاريخ نفسه.
    """
    return sale_date + timedelta(days=remaining_days)


def display_secondary_results(result: SecondarySaleResult):
    """
    Displays the results of the secondary sale analysis in styled metric cards.

    Args:
        result: The SecondarySaleResult object containing calculation outputs.
    """
    st.markdown(
        "<div class='card--section-header'><h2 class='section-title'>"
        "نتائج تحليل البيع الثانوي</h2></div>",
        unsafe_allow_html=True,
    )

    # Row 1: Purchase Price, Sale Price, Gross Profit
    col1, col2, col3 = st.columns(3)
    with col1:
        st.markdown(
            f"<div class='metric-card blue'><span class='metric-title'>"
            f"سعر الشراء الأصلي</span><span class='metric-value'>"
            f"{format_currency(result.original_purchase_price)}</span></div>",
            unsafe_allow_html=True,
        )
    with col2:
        st.markdown(
            f"<div class='metric-card yellow'><span class='metric-title'>"
            f"سعر البيع الثانوي</span><span class='metric-value'>"
            f"{format_currency(result.sale_price)}</span></div>",
            unsafe_allow_html=True,
        )
    with col3:
        st.markdown(
            f"<div class='metric-card green-dark'><span class='metric-title'>"
            f"الربح/الخسارة الإجمالية</span><span class='metric-value{_value_class(result.gross_profit)}'>"
            f"{isolate_ltr(format_currency(result.gross_profit))}</span></div>",
            unsafe_allow_html=True,
        )

    # Row 2: Tax, Net Profit, Period Yield
    col4, col5, col6 = st.columns(3)
    with col4:
        st.markdown(
            f"<div class='metric-card red'><span class='metric-title'>"
            f"الضريبة المستحقة</span><span class='metric-value'>"
            f"{format_currency(result.tax_amount)}</span></div>",
            unsafe_allow_html=True,
        )
    with col5:
        st.markdown(
            f"<div class='metric-card green-light'><span class='metric-title'>"
            f"صافي الربح/الخسارة</span><span class='metric-value{_value_class(result.net_profit)}'>"
            f"{isolate_ltr(format_currency(result.net_profit))}</span></div>",
            unsafe_allow_html=True,
        )
    with col6:
        st.markdown(
            f"<div class='metric-card cyan'><span class='metric-title'>"
            f"نسبة العائد للفترة</span><span class='metric-value{_value_class(result.period_yield)}'>"
            f"{isolate_ltr(f'{result.period_yield:.2f}%')}</span></div>",
            unsafe_allow_html=True,
        )

    st.info(
        "ملاحظة: صافي الربح/الخسارة هو الفرق بعد احتساب الضريبة فقط، ولا يشمل رسوم البنك."
    )


def render_secondary_sale_calculator():
    """Renders the secondary sale calculator interface and handles user interactions."""
    # جدول كل الجلسات: منه بتتحدد الآجال المتاحة والأيام الفعلية لكل أجل
    hist_df = StateManager.get("historical_df")
    with st.container():
        df_data = st.session_state.get("df_data")
        use_latest_original = st.session_state.get("use_latest_original", False)

        # --- Input Fields ---
        row1_col1, row1_col2, row1_col3 = st.columns(3)
        with row1_col1:
            # حقل نصي منسّق زي الحاسبة الأساسية: 25,000 مش 25000، والفاصلة
            # بتتشال عند القراءة قبل أي حساب
            # نفس حقل الحاسبة الأساسية بالظبط: نفس الزرارين ونفس التنسيق.
            face_value = render_face_value_input(
                "sec_face_value",
                row_key="sec_face_row",
                dec_key="sec_face_dec",
                inc_key="sec_face_inc",
                label=prepare_arabic_text("القيمة الاسمية (جنيه)"),
            )
        with row1_col3:
            original_tenor = st.selectbox(
                prepare_arabic_text("أجل الإذن الأصلي"),
                active_tenors(hist_df, C.TENORS),
                format_func=lambda x: counted(x, "day"),
                key="sec_tenor",
            )

        with row1_col2:
            original_yield_value = st.session_state.get("sec_orig_yield", 25.0)
            if use_latest_original and df_data is not None and not df_data.empty:
                filtered_df = df_data[df_data[C.TENOR_COLUMN_NAME] == original_tenor]
                if not filtered_df.empty:
                    original_yield_value = float(
                        filtered_df[C.YIELD_COLUMN_NAME].iloc[0]
                    )
                    # مع وجود key يتجاهل Streamlit وسيط value بعد أول رسم
                    st.session_state["sec_orig_yield"] = original_yield_value

            original_yield = st.number_input(
                prepare_arabic_text("معدل العائد الأصلي (%)"),
                min_value=0.001,
                step=0.001,
                format="%.3f",
                key="sec_orig_yield",
                disabled=use_latest_original,
                **(
                    {}
                    if "sec_orig_yield" in st.session_state
                    else {"value": original_yield_value}
                ),
            )

        row2_col1, row2_col2, row2_col3 = st.columns(3)
        with row2_col1:
            tenor_days = calc_days(original_tenor, hist_df)
            max_holding = tenor_days - 1
            # «أقل من الأجل» قاعدة عمل، فبتتفحص هنا برسالة عربية واضحة؛
            # max_value بتاع Streamlit كان بيطلع رسالة إنجليزية مقصوصة جوه إطار الحقل
            holding_days = st.number_input(
                prepare_arabic_text("عدد أيام الاحتفاظ"),
                min_value=1,
                value=min(30, max_holding),
                step=1,
                key="sec_holding",
            )
            holding_error = (
                prepare_arabic_text(
                    "أيام الاحتفاظ يجب أن تكون أقل من أجل الإذن الأصلي."
                )
                if holding_days >= tenor_days
                else None
            )
            if holding_error:
                notify("error", holding_error)
        with row2_col2:
            tax_rate = st.number_input(
                prepare_arabic_text("معدل الضريبة (%)"),
                min_value=0.0,
                max_value=100.0,
                value=C.DEFAULT_TAX_RATE_PERCENT,
                step=0.1,
                format="%.1f",
                key="sec_tax",
            )
        with row2_col3:
            secondary_yield = st.number_input(
                prepare_arabic_text("معدل العائد الثانوي (%)"),
                min_value=0.001,
                max_value=50.0,
                value=24.0,
                step=0.001,
                format="%.3f",
                key="sec_sec_yield",
            )

        use_latest_original = st.checkbox(
            prepare_arabic_text("استخدام أحدث عائد متاح"),
            value=use_latest_original,
            key="use_latest_original",
        )

    # --- بطاقات التواريخ: تاريخ الشراء هو اللي بيتعدّل، والباقي بيتحرك معاه ---
    # تاريخ البيع = تاريخ الشراء + أيام الاحتفاظ، والاستحقاق = تاريخ الشراء + الأجل.
    # يعني الشراء هو المرساة، وتغييره بيحرّك البطاقتين اللي تحته.
    today = datetime.now(pytz.timezone(C.TIMEZONE)).date()
    if "sec_purchase_date" not in st.session_state:
        st.session_state["sec_purchase_date"] = today - timedelta(days=holding_days)
    elif not st.session_state.get("sec_purchase_touched", False):
        # ما لم يعدّله بإيده: يفضل مربوط بأيام الاحتفاظ زي الشاشة القديمة بالظبط.
        st.session_state["sec_purchase_date"] = today - timedelta(days=holding_days)

    purchase_date = st.session_state["sec_purchase_date"]
    sale_date = purchase_date + timedelta(days=holding_days)
    maturity_date = maturity_date_for(purchase_date, tenor_days)
    editing_purchase = bool(st.session_state.get("sec_purchase_editing", False))

    # إذن لسه مجاش مايتحصلش، فماينفعش يتباع: تاريخ شراء في المستقبل مرفوض.
    purchase_guard = (
        prepare_arabic_text(
            "تاريخ الشراء بعد النهاردة: الإذن لسه مجاش، ومينفعش يتباع قبل ما يتحصّل."
        )
        if purchase_date > today
        else None
    )

    def _open_purchase_editor() -> None:
        st.session_state["sec_purchase_editing"] = True

    def _close_purchase_editor() -> None:
        st.session_state["sec_purchase_editing"] = False
        st.session_state["sec_purchase_touched"] = True

    def _date_card(key: str, title: str, value: str) -> None:
        with st.container(key=key):
            st.markdown(
                f"<div class='date-title'>{title}</div>"
                f"<div class='date-value'>{value}</div>",
                unsafe_allow_html=True,
            )

    with st.container(key="sec_date_row", horizontal=True):
        with st.container(key="sec_purchase_card"):
            st.markdown(
                "<div class='date-title'>تاريخ الشراء<span class='date-pen'>✎</span></div>",
                unsafe_allow_html=True,
            )
            if editing_purchase:
                st.date_input(
                    prepare_arabic_text("تاريخ الشراء"),
                    key="sec_purchase_date",
                    label_visibility="collapsed",
                    on_change=_close_purchase_editor,
                )
            else:
                st.button(
                    purchase_date.strftime("%d/%m/%Y"),
                    key="sec_purchase_open",
                    on_click=_open_purchase_editor,
                    help=None,
                )
        _date_card("sec_sale_card", "تاريخ البيع", sale_date.strftime("%d/%m/%Y"))
        _date_card(
            "sec_maturity_card", "تاريخ الاستحقاق", maturity_date.strftime("%d/%m/%Y")
        )

    st.markdown(
        "<div class='metric-caption'>إذا وقع في عطلة، فالتحصيل أول يوم عمل</div>",
        unsafe_allow_html=True,
    )
    if purchase_guard:
        st.error(purchase_guard)

    face_value_error = validate_face_value(face_value)
    if face_value_error:
        notify("error", prepare_arabic_text(face_value_error))
    calculate_button = st.button(
        "تحليل البيع الثانوي 💸",
        type="primary",
        width="stretch",
        key="sec_analyze",
        disabled=bool(face_value_error or holding_error or purchase_guard),
    )

    result_to_display = None

    if calculate_button:
        try:
            inputs = {
                "face_value": face_value,
                "original_yield": original_yield,
                "original_tenor": tenor_days,
                "holding_days": holding_days,
                "secondary_yield": secondary_yield,
                "tax_rate": tax_rate,
            }
            input_model = InputModelFactory.create_secondary_sale_input(inputs)
            result = analyze_secondary_sale(input_model)

            secondary_results_repo.save("latest", result)
            secondary_results_repo.save("inputs", inputs)
            result_to_display = result

        except Exception as e:
            logger.error("secondary sale analysis failed: %s", type(e).__name__)
            notify(
                "error",
                "تعذّر إتمام التحليل. تحقّق من المدخلات وحاول مرة أخرى.",
            )

    elif not face_value_error:
        # On first load or rerun, try to get the last saved result
        result_to_display = secondary_results_repo.get("latest")

    if result_to_display:
        display_secondary_results(result_to_display)
        render_sale_to_ledger(secondary_results_repo.get("inputs"), result_to_display)

    # --- قسم شرح المعادلات (قابل للطي) ---
    with st.expander("شرح المعادلات والمصطلحات 🔍"):
        st.markdown("<h4>كيف يتم حساب البيع الثانوي؟</h4>", unsafe_allow_html=True)
        st.markdown(
            "🧮 **سعر الشراء الأصلي** = القيمة الاسمية ÷ [1 + (معدل العائد الأصلي × الأجل الأصلي ÷ 365)]"
        )
        st.markdown(
            "💸 **سعر البيع الثانوي** = القيمة الاسمية ÷ [1 + (معدل العائد الثانوي × الأيام المتبقية ÷ 365)]"
        )
        st.markdown("📊 **الأيام المتبقية** = الأجل الأصلي - عدد أيام الاحتفاظ")
        st.markdown(
            "💰 **الربح/الخسارة** = سعر البيع الثانوي - سعر الشراء الأصلي - الضريبة"
        )

        st.info(
            "💡 **ملاحظة مهمة:** معادلة البيع الثانوي تحسب السعر الذي يجب أن يُباع به الإذن لتحقيق العائد المطلوب في السوق الثانوي. كلما زاد العائد الثانوي، انخفض سعر البيع."
        )


# نسخة fragment: الضغط على أي زرار جوه القسم بيعيد رسم القسم ده بس مش الصفحة كلها
render_secondary_sale_calculator_fragment = st.fragment(
    render_secondary_sale_calculator
)
