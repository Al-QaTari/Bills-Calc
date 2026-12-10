# ui/historical_data_view.py
import html
import math
from datetime import timedelta

import pandas as pd
import plotly.express as px
import plotly.graph_objects as go
import streamlit as st

import constants as C
import ledger
import market_compare as mc
from state_manager import StateManager
from tenors import normalize_tenor_column, tenor_color
from utils import counted, prepare_arabic_text

# عمود التاريخ المشتق اللي بيغذّي الرسم والتصفية (تاريخ الجلسة، مش وقت السحب)
DATE_AXIS = "_session_date_dt"

# نص العرض بس. القيم نفسها ثابتة عشان مقارنات الفلترة وحالة الجلسة ما تتأثرش.
_DATE_FILTER_LABELS = {
    "فترة محددة": "فترة محددة",
    "آخر 30 يوم": "آخر 30 يومًا",
    "آخر 90 يوم": "آخر 90 يومًا",
    "آخر سنة": "آخر سنة",
    "كل البيانات": "كل البيانات",
}

_LAST_COL = "آخر عائد"


def render_historical_data_view():
    """عرض البيانات التاريخية للعوائد"""
    df = StateManager.get("historical_df", pd.DataFrame())
    if df.empty:
        st.error(prepare_arabic_text("⚠️ لا توجد بيانات تاريخية متاحة."))
        st.info(
            prepare_arabic_text(
                "يمكنك جلب البيانات من «التحديث الشامل» في لوحة الإدارة."
            )
        )
        return

    # توحيد الأجل (357/336 -> 364) عشان أذن السنة يظهر كأجل واحد في الجداول والرسوم
    df = normalize_tenor_column(
        df, C.TENOR_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME
    ).copy()
    if df.empty:
        st.error(prepare_arabic_text("⚠️ لا توجد بيانات تاريخية متاحة."))
        return

    # محور التاريخ في الواجهة هو تاريخ الجلسة (العطاء) نفسه، مش وقت السحب:
    # scrape_date بيتسجل 22:00 UTC ليلة العطاء، فكان الرسم وحدود التصفية بيظهروا
    # يومًا قبل تاريخ الجلسة اللي في الكروت والشريط. عمود مشتق هنا فقط،
    # والبيانات المخزنة ما بتتغيرش.
    df[DATE_AXIS] = pd.to_datetime(
        df[C.SESSION_DATE_COLUMN_NAME], format="%d/%m/%Y", errors="coerce"
    )
    # بعض المصادر بتكتب التاريخ ISO (YYYY-MM-DD)؛ بنقراه كمان بدل ما السطر يضيع
    iso_rows = df[DATE_AXIS].isna()
    if iso_rows.any():
        df.loc[iso_rows, DATE_AXIS] = pd.to_datetime(
            df.loc[iso_rows, C.SESSION_DATE_COLUMN_NAME],
            format="%Y-%m-%d",
            errors="coerce",
        )
    df = df.dropna(subset=[DATE_AXIS])
    if df.empty:
        st.error(prepare_arabic_text("⚠️ لا توجد بيانات تاريخية متاحة."))
        return
    df = df.sort_values(by=DATE_AXIS)

    all_tenors = sorted(df[C.TENOR_COLUMN_NAME].unique())
    min_date = df[DATE_AXIS].min().date()
    max_date = df[DATE_AXIS].max().date()

    # نفس لوحة ألوان الآجال في الكروت: المفتاح لازم يطابق نص المحور/الأسطورة نفسه
    # (counted)، وإلا اللون يضيع بصمت
    color_map = {counted(t, "day"): tenor_color(t) for t in all_tenors}

    with st.expander(prepare_arabic_text("خيارات العرض والتصفية ⚙️"), expanded=False):
        # عكس ترتيب الأعمدة لتناسب الواجهة العربية
        col1, col2 = st.columns([2, 3])

        with col1:
            st.markdown(
                f"<h6 class='view-header'>{prepare_arabic_text('تصفية البيانات')}</h6>",
                unsafe_allow_html=True,
            )
            selected_tenors = st.multiselect(
                prepare_arabic_text("آجال الأذون (أيام)"),
                options=all_tenors,
                default=all_tenors,
                format_func=lambda x: counted(x, "day"),
                # Streamlit بيحط "Choose an option" بالإنجليزي لو الحقل فاضي،
                # والواجهة عربية بالكامل.
                placeholder=prepare_arabic_text("اختر الآجال"),
            )

            date_filter_type = st.radio(
                "نوع الفترة الزمنية",
                ["فترة محددة", "آخر 30 يوم", "آخر 90 يوم", "آخر سنة", "كل البيانات"],
                horizontal=True,
                index=2,
                key="date_filter_type",
                format_func=lambda v: _DATE_FILTER_LABELS[v],
            )

            # كل وضع بيحدد الطرفين بنفسه: قبل كده سلسلة else كانت بتكتب فوق
            # تاريخ البداية اللي اختاره المستخدم في وضع «فترة محددة».
            if date_filter_type == "فترة محددة":
                start_date = st.date_input(
                    "تاريخ البداية",
                    max(min_date, (max_date - timedelta(days=90))),
                    min_value=min_date,
                    max_value=max_date,
                )
                end_date = st.date_input(
                    "تاريخ النهاية", max_date, min_value=min_date, max_value=max_date
                )
            elif date_filter_type == "آخر 30 يوم":
                end_date = max_date
                start_date = max(min_date, (max_date - timedelta(days=30)))
            elif date_filter_type == "آخر 90 يوم":
                end_date = max_date
                start_date = max(min_date, (max_date - timedelta(days=90)))
            elif date_filter_type == "آخر سنة":
                end_date = max_date
                start_date = max(min_date, (max_date - timedelta(days=365)))
            else:  # كل البيانات
                end_date = max_date
                start_date = min_date

        with col2:
            st.markdown(
                f"<h6 class='view-header'>{prepare_arabic_text('خيارات العرض')}</h6>",
                unsafe_allow_html=True,
            )
            chart_type = st.selectbox(
                "نوع الرسم البياني", ["خط متصل", "مخطط شريطي", "نقاط"]
            )

        st.markdown("<hr class='content-divider-hr'>", unsafe_allow_html=True)

    filtered_df = df[
        (df[C.TENOR_COLUMN_NAME].isin(selected_tenors))
        & (df[DATE_AXIS].dt.date >= start_date)
        & (df[DATE_AXIS].dt.date <= end_date)
    ].copy()  # إنشاء نسخة لتجنب SettingWithCopyWarning

    if filtered_df.empty:
        st.warning(prepare_arabic_text("لا توجد بيانات تطابق معايير التصفية المحددة."))
        return

    st.markdown(
        f"<div class='section-title' style='text-align:center'><h3 style='text-align:center'>{prepare_arabic_text('تطور معدلات العائد')}</h3></div>",
        unsafe_allow_html=True,
    )

    # إضافة عمود tenor_label للبيانات المصفاة
    filtered_df["tenor_label"] = [
        counted(t, "day") for t in filtered_df[C.TENOR_COLUMN_NAME]
    ]
    # ترتيب الآجال تصاعديًا عشان الأسطورة وترتيب الخطوط يطلعوا مرتبين
    filtered_df = filtered_df.sort_values([C.TENOR_COLUMN_NAME, DATE_AXIS])

    if chart_type == "خط متصل":
        fig = px.line(
            filtered_df,
            x=DATE_AXIS,
            y=C.YIELD_COLUMN_NAME,
            color="tenor_label",
            labels={"tenor_label": "أجل الاستحقاق"},
            markers=True,
            color_discrete_map=color_map,
        )
        fig.update_layout(
            xaxis_title="التاريخ",
            hovermode="x unified",
        )
        # تواريخ المحور أفقي بصيغة يوم/شهر (بدل أسماء الشهور الإنجليزية)
        fig.update_xaxes(tickformat="%d/%m")
        # توحيد سمك ونوع الخط
        fig.update_traces(line=dict(width=3, dash="solid"))
    elif chart_type == "نقاط":
        fig = px.scatter(
            filtered_df,
            x=DATE_AXIS,
            y=C.YIELD_COLUMN_NAME,
            color="tenor_label",
            labels={"tenor_label": "أجل الاستحقاق"},
            size_max=10,
            color_discrete_map=color_map,
        )
        fig.update_layout(
            xaxis_title="التاريخ",
            hovermode="x unified",
        )
        fig.update_xaxes(tickformat="%d/%m")
    elif chart_type == "مخطط شريطي":
        bar_df = (
            filtered_df.groupby(["tenor_label"])[C.YIELD_COLUMN_NAME]
            .mean()
            .reset_index()
        )
        fig = px.bar(
            bar_df,
            x="tenor_label",
            y=C.YIELD_COLUMN_NAME,
            color="tenor_label",
            labels={"tenor_label": "أجل الاستحقاق"},
            text_auto=".2f",
            color_discrete_map=color_map,
        )
        fig.update_layout(
            xaxis_title="أجل الاستحقاق",
        )
        # توحيد سمك ونوع حدود الأعمدة، والقيمة بنسبة مئوية زي باقي الرسوم
        fig.update_traces(
            marker_line_width=2,
            marker_line_color="#333",
            texttemplate="%{y:.2f}%",
            textposition="outside",
        )

    # إضافة تنسيق إضافي للرسم البياني
    fig.update_layout(
        font=dict(family="Arial, sans-serif", size=12),
        plot_bgcolor="rgba(0,0,0,0)",
        paper_bgcolor="rgba(0,0,0,0)",
        margin=dict(l=50, r=50, t=80, b=50),
        legend=dict(orientation="h", yanchor="bottom", y=1.02, xanchor="right", x=1),
    )
    # الوحدة على أرقام المحور نفسه (%) بدل عنوان رأسي متدور بيتزنق في الأرقام
    fig.update_yaxes(title_text=None, ticksuffix="%", tickformat=".1f", automargin=True)

    # الحاوية بكى معروف عشان CSS يدّيها إطار زي باقي الكروت (من غير ما نغيّر مقاس الرسم)
    with st.container(key="yield_trend_card"):
        st.plotly_chart(fig, width="stretch", config={"displayModeBar": False})

    st.markdown("<hr class='content-divider-hr'>", unsafe_allow_html=True)
    render_market_insights(df, filtered_df)


def _takeaway(html: str) -> None:
    """جملة الخلاصة في صندوق واحد في النص."""
    st.markdown(
        "<div style='text-align:center;direction:rtl;background:rgba(59,130,246,.14);"
        "border:1px solid rgba(59,130,246,.35);border-radius:.75rem;padding:.8rem 1rem;"
        f"font-weight:600;line-height:1.7'>{html}</div>",
        unsafe_allow_html=True,
    )


def _plain_layout(fig, title: str | None = None):
    """إطار الرسم الموحد. العنوان اختياري: العنوان الأساسي فوق الرسم في h3."""
    layout = dict(
        font=dict(family="Arial, sans-serif", size=13),
        plot_bgcolor="rgba(0,0,0,0)",
        paper_bgcolor="rgba(0,0,0,0)",
        margin=dict(l=64, r=30, t=30, b=40),
        showlegend=False,
        dragmode=False,
    )
    if title:
        layout["title"] = dict(text=prepare_arabic_text(title), x=0.5, xanchor="center")
    fig.update_layout(**layout)
    return fig


def _ledger_open_bills():
    """قراءة واحدة لكل رسم: (أذونك المفتوحة أو None لو مش داخل، وفيه أذون مفتوحة أصلًا؟).

    قبل كده الرسم كان بيقرا الدفتر كله مرتين في الرسمة الواحدة، ومرة منهم لزائر
    مش داخل بكلمة المرور: قراءة كاملة بكل المبالغ عشان سؤال «فيه أذون مفتوحة؟» بس.
    دلوقتي الزائر بياخد القراءة الضيقة (list_strip_rows) اللي مفيهاش أي مبلغ.
    """
    try:
        import ledger_auth

        if ledger_auth.is_authenticated():
            numbered = ledger.number_rows(ledger.LedgerStore().list_all())
            bills = [r for r in numbered if ledger.is_open(r)]
            return bills, bool(bills)
        rows = ledger.LedgerStore().list_strip_rows()
        return None, any(ledger.is_open(r) for r in rows)
    except Exception:  # noqa: BLE001  (القاعدة مش متاحة: نكمل من غير المحفظة)
        return None, False


def _my_open_bills():
    """أذونك المفتوحة، بس لو الدفتر مفتوح بكلمة المرور. غير كده بيرجع None."""
    return _ledger_open_bills()[0]


def _ledger_has_open_bills() -> bool:
    """هل في المحفظة أذون مفتوحة؟ العدد بس، من غير كلمة المرور."""
    return _ledger_open_bills()[1]


def _latest_bar_figure(latest: pd.DataFrame, bills) -> go.Figure:
    """أعمدة آخر عائد لكل أجل: لون لكل أجل، ومحور رأسي مش من الصفر."""
    tenors = [int(t) for t in latest["tenor"]]
    labels = [counted(t, "day") for t in tenors]
    values = [float(v) for v in latest["yield"]]
    fig = go.Figure(
        go.Bar(
            x=labels,
            y=values,
            text=[f"{v:.2f}%" for v in values],
            textposition="outside",
            marker_color=[tenor_color(t) for t in tenors],
            hovertemplate="%{x}: %{y:.2f}%<extra></extra>",
        )
    )
    points = [
        (
            counted(int(mc.normalize_tenor(r["tenor_days"])), "day"),
            float(r["yield_rate"]),
            f"أذنك #{ledger.display_no(r)}",
        )
        for r in (bills or [])
    ]
    if points:
        fig.add_trace(
            go.Scatter(
                x=[p[0] for p in points],
                y=[p[1] for p in points],
                mode="markers",
                marker=dict(color="#FFD700", size=12, symbol="diamond"),
                text=[p[2] for p in points],
                hovertemplate="%{text}: %{y:.2f}%<extra></extra>",
            )
        )
    # كل القيم في نطاق ضيق (حوالي 25–27%)، فمن الصفر الأعمدة بتطلع نفس الطول
    # والفرق بين الآجال بيختفي. بنبدأ من تحت أقل قيمة بشوية ونسيب مساحة لفوق.
    span = values + [p[1] for p in points]
    low = math.floor((min(span) - 0.2) * 10) / 10
    high = math.ceil((max(span) + 0.45) * 10) / 10
    if high - low < 1.0:
        high = low + 1.0
    fig.update_yaxes(
        title_text=None,
        range=[low, high],
        tickformat=".1f",
        ticksuffix="%",
        automargin=True,
    )
    return fig


def _stats_table_html(table: pd.DataFrame) -> str:
    """جدول الإحصاءات كـ HTML بدل dataframe: بيوصل عرضه كله على الموبايل."""
    float_cols = {c for c in table.columns if pd.api.types.is_float_dtype(table[c])}
    # أي نص بيتحط في HTML بيتعمله escape هنا عند نقطة الحقن
    head = "".join(f"<th scope='col'>{html.escape(str(c))}</th>" for c in table.columns)
    rows = []
    for _, row in table.iterrows():
        cells = []
        for c in table.columns:
            text = f"{float(row[c]):,.2f}%" if c in float_cols else str(row[c])
            cls = " class='stats-last'" if c == _LAST_COL else ""
            cells.append(f"<td{cls}>{html.escape(text)}</td>")
        rows.append("<tr>" + "".join(cells) + "</tr>")
    return (
        "<div class='stats-grid-wrap'><table class='stats-grid' dir='rtl'>"
        f"<thead><tr>{head}</tr></thead><tbody>{''.join(rows)}</tbody></table></div>"
    )


def render_market_insights(df: pd.DataFrame, filtered_df: pd.DataFrame) -> None:
    """منحنى العائد والتحليل الإحصائي بلغة بسيطة، مقفولين لحد ما تفتحهم."""
    with st.expander("افهم السوق ببساطة (منحنى العائد وإحصائيات) 📊", expanded=True):
        sessions = mc.prepare_sessions(df)
        f_sessions = mc.prepare_sessions(filtered_df)
        latest = mc.latest_by_tenor(sessions)

        st.markdown(
            "<div class='section-title' style='text-align:center'><h3 style='text-align:center'>آخر عائد لكل أجل</h3></div>",
            unsafe_allow_html=True,
        )
        _takeaway(mc.curve_takeaway(latest))
        st.caption(
            "كل عمود يمثل آخر عطاء سُجّل لأجل معين، ولكل أجل لونه في باقي التطبيق. "
            "المحور الرأسي يبدأ قريبًا من أقل عائد وليس من الصفر، حتى تظهر الفروق "
            "الصغيرة بين الآجال."
        )
        if not latest.empty:
            bills, has_open_bills = _ledger_open_bills()
            fig = _latest_bar_figure(latest, bills)
            if bills:
                st.caption(
                    "الماسة الذهبية تمثل عائد أذونك المفتوحة، وتُقارن بالأعمدة 💎"
                )
            elif bills is None and has_open_bills:
                st.caption("إذا دخلت إلى «محفظتي» بكلمة المرور، ستظهر أذونك على الرسم.")
            # نفس إطار الكروت زي رسم تطور العائد (من غير تغيير في مقاس الرسم)
            with st.container(key="market_bar_card"):
                st.plotly_chart(
                    _plain_layout(fig),
                    width="stretch",
                    config={"displayModeBar": False},
                )

        st.markdown("<hr class='content-divider-hr'>", unsafe_allow_html=True)
        st.markdown(
            "<div class='section-title' style='text-align:center'><h3 style='text-align:center'>العائد خلال الفترة المختارة</h3></div>",
            unsafe_allow_html=True,
        )
        stats = mc.period_stats(f_sessions)
        _takeaway(mc.range_takeaway(stats))
        if not stats.empty:
            table = pd.DataFrame(
                {
                    "الأجل": [counted(int(t), "day") for t in stats["tenor"]],
                    "الأقل": stats["min"],
                    "الأعلى": stats["max"],
                    _LAST_COL: stats["last"],
                }
            )
            st.markdown(_stats_table_html(table), unsafe_allow_html=True)
            st.caption(
                "الأقل والأعلى هما أدنى وأعلى عائد سُجّل في الفترة المختارة، "
                "وآخر عائد هو أحدث عطاء لكل أجل."
            )
