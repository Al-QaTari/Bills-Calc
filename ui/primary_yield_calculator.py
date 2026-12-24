# ui/primary_yield_calculator.py
import logging
from datetime import date

import streamlit as st

import constants as C
import ledger
from factories import InputModelFactory
from state_manager import Repository, StateManager
from tenors import active_tenors, calc_days
from treasury_core.calculations import calculate_primary_yield
from treasury_core.models import PrimaryYieldResult
from ui.portfolio import remember_calculation, render_save_to_ledger
from utils import (
    clear_notice,
    counted,
    format_currency,
    format_face_value,
    notify,
    parse_face_value,
    prepare_arabic_text,
    validate_face_value,
)

# إنشاء خزان للنتائج
primary_results_repo = Repository[PrimaryYieldResult]("primary_yield")
logger = logging.getLogger(__name__)


# مفتاح حقل القيمة الاسمية في session_state (الحقل نصّي، والقيمة اللي جواه
# بتتخزن زي ما هي منسّقة بفواصل الآلاف).
FACE_VALUE_KEY = "face_value_text"
FACE_VALUE_DEC_KEY = "face_value_dec"
FACE_VALUE_INC_KEY = "face_value_inc"
FACE_VALUE_ROW_KEY = "face_value_row"


def step_face_value(direction: float, key: str = FACE_VALUE_KEY) -> None:
    """زرار ±: بيحرّك القيمة الاسمية خطوة 25,000 جوه الحدود المسموحة."""
    current = parse_face_value(st.session_state.get(key))
    if current is None:
        current = float(C.MIN_T_BILL_AMOUNT)
    stepped = current + direction * float(C.T_BILL_AMOUNT_STEP)
    stepped = min(max(stepped, float(C.MIN_T_BILL_AMOUNT)), float(C.MAX_T_BILL_AMOUNT))
    st.session_state[key] = format_face_value(stepped)


def render_face_value_input(
    key: str = FACE_VALUE_KEY,
    *,
    row_key: str = FACE_VALUE_ROW_KEY,
    dec_key: str = FACE_VALUE_DEC_KEY,
    inc_key: str = FACE_VALUE_INC_KEY,
    label: str = "القيمة الاسمية",
) -> float:
    """حقل القيمة الاسمية: نص بيقبل "25,000" زي ما هو، وزرارين ± بخطوة 25,000.

    الحقل نصّي مش حقل أرقام: حقل الأرقام بيعرض 250000 من غير فواصل آلاف، فمش
    بيبان لو المستخدم زوّد صفر أو نقصه. هنا بنعيد تنسيق القيمة بفواصل الآلاف
    بعد كل إدخال صحيح، فشكل الرقم نفسه بيأكد مقداره. بيرجّع NaN لو النص مش
    رقم مفهوم، عشان validate_face_value يقول "غير صحيحة" بدل رسالة الحد الأدنى.
    """
    if key not in st.session_state:
        st.session_state[key] = format_face_value(C.MIN_T_BILL_AMOUNT)
    else:
        # إعادة التنسيق لازم تكون قبل رسم الحقل: Streamlit بيرفض تعديل مفتاح
        # ويدجت بعد رسمه في نفس التشغيل.
        _parsed = parse_face_value(st.session_state.get(key))
        if _parsed is not None and validate_face_value(_parsed) is None:
            _canonical = format_face_value(_parsed)
            if st.session_state[key] != _canonical:
                st.session_state[key] = _canonical
    # صف أفقي واحد: "−" يمين و"+" شمال زي حقل الأرقام القديم. الحاوية بـ key
    # عشان CSS يخليها صف واحد على الموبايل كمان: أعمدة Streamlit بتتكدس عمودي
    # على الشاشات الضيقة، وكانت بتخلي الزرارين فوق وتحت الحقل.
    with st.container(key=row_key):
        st.button(
            "\u2212",
            key=dec_key,
            on_click=step_face_value,
            args=(-1, key),
            width="stretch",
        )
        raw_text = st.text_input(
            label=label,
            label_visibility="collapsed",
            key=key,
            placeholder="",
        )
        st.button(
            "+",
            key=inc_key,
            on_click=step_face_value,
            args=(1, key),
            width="stretch",
        )
    parsed = parse_face_value(raw_text)
    return float("nan") if parsed is None else parsed


def render_primary_yield_calculator():
    """عرض حاسبة العائد الأساسية"""
    # جدول كل الجلسات: منه بتتحدد الآجال المتاحة والأيام الفعلية لكل أجل
    hist_df = StateManager.get("historical_df")
    with st.container():
        # ترتيب مربعات الإدخال في صف أفقي واحد من 4 أعمدة
        col1, col2, col3, col4 = st.columns(4)
        with col1:
            st.markdown(
                """<div class='input-label'>القيمة الاسمية (جنيه)</div>""",
                unsafe_allow_html=True,
            )
            face_value = render_face_value_input()
        with col2:
            st.markdown(
                """<div class='input-label'>معدل العائد (%)</div>""",
                unsafe_allow_html=True,
            )
            df_data = StateManager.get("df_data", None)
            default_yield_float = 25.0
            if "use_latest" in st.session_state:
                use_latest = st.session_state["use_latest"]
            else:
                use_latest = False
            if use_latest and df_data is not None and not df_data.empty:
                tenor_value = st.session_state.get("tenor", 91)
                filtered_df = df_data[df_data[C.TENOR_COLUMN_NAME] == tenor_value]
                value_for_input = (
                    float(filtered_df[C.YIELD_COLUMN_NAME].iloc[0])
                    if not filtered_df.empty
                    else default_yield_float
                )
                # في Streamlit الحديث، مع وجود key يتجاهل الحقل وسيط value بعد أول رسم،
                # فنكتب القيمة مباشرة في session_state قبل إنشاء الحقل.
                st.session_state["yield_rate_input"] = value_for_input
            else:
                value_for_input = default_yield_float
            _yield_kwargs = (
                {}
                if "yield_rate_input" in st.session_state
                else {"value": value_for_input}
            )
            yield_rate = st.number_input(
                label="معدل العائد",
                label_visibility="collapsed",
                min_value=0.001,
                max_value=50.0,
                step=0.001,
                format="%.3f",
                disabled=use_latest,
                key="yield_rate_input",
                **_yield_kwargs,
            )
        with col3:
            st.markdown(
                """<div class='input-label'>أجل الإذن (يوم)</div>""",
                unsafe_allow_html=True,
            )
            tenor_options = active_tenors(hist_df, C.TENORS)
            tenor = st.selectbox(
                label="أجل الإذن",
                label_visibility="collapsed",
                options=tenor_options,
                index=0,
                format_func=lambda x: counted(x, "day"),
            )
            _prev_tenor = st.session_state.get("tenor")
            if _prev_tenor is None:
                # أول فتح للصفحة: بنسجل الأجل من غير rerun. الـ rerun هنا كان بيعيد
                # بناء الصفحة كلها بعد ما ظهرت، فالزرار يختفي ثانيتين وأي ضغطة بتضيع.
                st.session_state["tenor"] = tenor
            elif _prev_tenor != tenor:
                st.session_state["tenor"] = tenor
                if use_latest and df_data is not None and not df_data.empty:
                    st.rerun()
        with col4:
            st.markdown(
                """<div class='input-label'>معدل الضريبة (%)</div>""",
                unsafe_allow_html=True,
            )
            tax_rate = st.number_input(
                label="معدل الضريبة",
                label_visibility="collapsed",
                min_value=0.0,
                max_value=100.0,
                value=C.DEFAULT_TAX_RATE_PERCENT,
                step=0.1,
                format="%.0f",
                # مفتاح عشان CSS يعرف إن الحقل ده نسبة مئوية ويحط العلامة جواه
                key="tax_rate_input",
            )
        # بعد صف الأعمدة الأربعة، أضف خيار استخدام أحدث عائد متاح في منتصف الصفحة
        st.markdown(
            "<div class='centered-container'></div>",
            unsafe_allow_html=True,
        )
        use_latest = st.checkbox(
            prepare_arabic_text("استخدام أحدث عائد متاح"),
            value=use_latest,
            key="use_latest",
        )

        face_value_error = validate_face_value(face_value)
        if face_value_error:
            notify("error", prepare_arabic_text(face_value_error))
        else:
            # القيمة بقت سليمة: كارت الخطأ القديم بيتقفل، ما يفضلش جنب نتيجة صحيحة
            clear_notice("error")

        # زر الحساب وسط الشاشة
        calculate_button = st.button(
            prepare_arabic_text("احسب العائد 💰"),
            type="primary",
            width="stretch",
            disabled=bool(face_value_error),
        )

    if calculate_button:
        try:
            input_model = InputModelFactory.create_primary_yield_input(
                {
                    "face_value": face_value,
                    "yield_rate": yield_rate,
                    "tenor": calc_days(tenor, hist_df),
                    "tax_rate": tax_rate,
                }
            )
            result = calculate_primary_yield(input_model)
            primary_results_repo.save("latest", result)
            _days = calc_days(tenor, hist_df)
            primary_results_repo.save(
                "inputs",
                {
                    "face_value": face_value,
                    "yield_rate": yield_rate,
                    "tenor": _days,
                    "tax_rate": tax_rate,
                },
            )
            remember_calculation(face_value, yield_rate, _days, tax_rate, result)
            display_primary_results(
                result,
                face_value,
                yield_rate,
                calc_days(tenor, hist_df),
                tax_rate,
            )
        except Exception as e:
            logger.error("primary yield calculation failed: %s", type(e).__name__)
            notify(
                "error",
                "تعذّر إتمام الحساب. تحقّق من المدخلات وحاول مرة أخرى.",
            )
    elif not face_value_error and primary_results_repo.exists("latest"):
        # نفس العرض الكامل بعد أي إعادة تشغيل (كان بيختفي كارتين وبيتسحب الصفحة)
        display_primary_results(
            primary_results_repo.get("latest"),
            **(primary_results_repo.get("inputs") or {}),
        )

    # زرار الحفظ في المحفظة بيظهر بس لما المدخلات الحالية سليمة: النتيجة
    # المعروضة ممكن تكون لمدخلات قديمة، والزرار بيسجّل بيه إذن بقيمة مش اللي
    # قدامه على الشاشة.
    if not face_value_error and primary_results_repo.exists("latest"):
        render_save_to_ledger()


def display_primary_results(
    result, face_value=None, yield_rate=None, tenor=None, tax_rate=None
):
    """عرض نتائج حساب العائد الأساسي."""
    st.markdown(
        "<div class='card--section-header'><h2 class='section-title'>نتائج الحساب الأساسية</h2></div>",
        unsafe_allow_html=True,
    )

    # Row 1: الكارت العلوي في عمود واحد من تلاتة، بنفس عرض كروت الصف اللي تحته
    if face_value is not None:
        # صافي المسترد = اللي دفعته فعلًا + صافي ربحك بعد الضريبة. الضريبة بتتحسب من
        # العائد فبتفضل في الحساب، فلما البنك يرد القيمة الاسمية بيرجع رأس المال كامل.
        # (قبل كده كان بيجمع القيمة الاسمية + صافي الربح، فالعائد الإجمالي بيتحسب مرتين.)
        net_recovered = result.purchase_price + result.net_return
        # أرقام سطر الشرح من الحساب الحالي نفسه (الضريبة والقيمة الاسمية)، مش مثال ثابت
        tax_txt = f"{float(result.tax_amount):,.2f}"
        face_txt = f"{float(face_value):,.2f}"
        _pad_right, _top_col, _pad_left = st.columns(3)
        with _top_col:
            st.markdown(
                f"<div class='metric-card gold'><span class='metric-title'>صافي المسترد بعد الضريبة</span><span class='metric-value'>{format_currency(net_recovered)}</span></div>",
                unsafe_allow_html=True,
            )
            st.markdown(
                f"<div class='metric-caption'>إذا تركت الضريبة ({tax_txt}) في الحساب، يعود المبلغ إلى أصله ({face_txt})</div>",
                unsafe_allow_html=True,
            )

    # Row 2
    col1, col2, col3 = st.columns(3)
    with col1:
        st.markdown(
            f"<div class='metric-card blue'><span class='metric-title'>سعر الشراء</span><span class='metric-value'>{format_currency(result.purchase_price)}</span></div>",
            unsafe_allow_html=True,
        )
    with col2:
        st.markdown(
            f"<div class='metric-card green-dark'><span class='metric-title'>العائد الإجمالي</span><span class='metric-value'>{format_currency(result.gross_return)}</span></div>",
            unsafe_allow_html=True,
        )
    with col3:
        st.markdown(
            f"<div class='metric-card red'><span class='metric-title'>الضريبة المستحقة</span><span class='metric-value'>{format_currency(result.tax_amount)}</span></div>",
            unsafe_allow_html=True,
        )

    # Row 3
    col4, col5, col6 = st.columns(3)
    with col4:
        st.markdown(
            f"<div class='metric-card green-light'><span class='metric-title'>صافي الربح</span><span class='metric-value'>{format_currency(result.net_return)}</span></div>",
            unsafe_allow_html=True,
        )
    with col5:
        st.markdown(
            f"<div class='metric-card purple'><span class='metric-title'>إجمالي المبلغ عند الاستحقاق</span><span class='metric-value'>{format_currency(result.total_payout)}</span></div>",
            unsafe_allow_html=True,
        )
    with col6:
        st.markdown(
            f"<div class='metric-card cyan'><span class='metric-title'>نسبة الربح الحقيقية</span><span class='metric-value'>{result.real_profit_percentage:.2f}%</span></div>",
            unsafe_allow_html=True,
        )

    if face_value is not None and tenor:
        # الرسوم من إعدادات اليوم زي التطبيق، مش من ثوابت الكود.
        fees = ledger.fee_estimates(
            float(face_value), int(tenor), ledger.read_fee_settings(date.today())
        )
        st.markdown(
            f"<div class='metric-card-container-centered'><div class='metric-card cyan'>"
            f"<span class='metric-title'>صافي الربح بعد الرسوم (تقدير)</span>"
            f"<span class='metric-value'>{format_currency(result.net_return - fees['total'])}</span></div></div>",
            unsafe_allow_html=True,
        )

    st.info(
        "تذكر أن قيمة الإذن عند الاستحقاق ثابتة وهي القيمة الاسمية، بينما يختلف سعر الشراء حسب معدل العائد."
    )

    # قسم شرح المعادلات (قابل للطي)
    with st.expander("شرح المعادلات والمصطلحات 🔍"):
        st.markdown("<h4>كيف يتم حساب العائد الأساسي؟</h4>", unsafe_allow_html=True)
        st.markdown(
            "🧮 **سعر الشراء** = القيمة الاسمية ÷ [1 + (معدل العائد × الأجل ÷ 365)]"
        )
        st.markdown("💰 **العائد الإجمالي** = القيمة الاسمية - سعر الشراء")
        st.markdown("💸 **الضريبة المستحقة** = العائد الإجمالي × معدل الضريبة ÷ 100")
        st.markdown("✅ **صافي الربح** = العائد الإجمالي - الضريبة المستحقة")
        st.markdown(
            "📊 **إجمالي المبلغ عند الاستحقاق** = القيمة الاسمية (يُدفع الإذن بقيمته الاسمية عند الاستحقاق، والربح ظاهر في بطاقة صافي الربح)"
        )
        st.markdown("🎯 **نسبة الربح الحقيقية** = (صافي الربح ÷ سعر الشراء) × 100")

        st.info(
            "💡 **ملاحظة مهمة:** معادلة سعر الشراء تحسب المبلغ الذي يجب دفعه اليوم للحصول على القيمة الاسمية عند الاستحقاق. كلما زاد العائد، انخفض سعر الشراء."
        )


# نسخة fragment: الضغط على أي زرار جوه القسم بيعيد رسم القسم ده بس مش الصفحة كلها
render_primary_yield_calculator_fragment = st.fragment(render_primary_yield_calculator)
