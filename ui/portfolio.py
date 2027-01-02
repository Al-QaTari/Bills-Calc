# ui/portfolio.py
"""دفتر المحفظة: تسجيل شراء الأذون من الحاسبة وعرض الأرباح المتوقعة والمحققة."""

import logging
import time
from datetime import timedelta

import pandas as pd
import streamlit as st
import streamlit.components.v1 as components

import constants as C
import db_access
import ledger
import ledger_auth
import market_compare as mc
from state_manager import StateManager
from timeutil import cairo_now
from utils import (
    counted,
    format_currency,
    format_date,
    isolate_ltr,
    notify,
    prepare_arabic_text,
    style_table_text,
)

logger = logging.getLogger(__name__)

LAST_CALC_KEY = "_ledger_last_calc"


def sale_fields(result) -> dict:
    """حقول البيع اللي بتتكتب على الإذن، من نتيجة حاسبة البيع الثانوي.

    `sale_net` هو الكاش بعد الضريبة، مش الربح: تعريفه في ترحيل 028
    (sale_net = sale_price - sale_tax)، والـAPI بيرفض أي قيمة تانية
    (handlers/ledger.ts). كتابة `net_profit` هنا كانت بتحط الربح (18,400 في مثال
    500,000 اسمية اتشرت بـ477,000 واتبيعت بـ500,000) مكان الكاش (495,400)،
    والشاشة كانت بتبان شبه صح بالغلط.
    """
    price = float(result.sale_price)
    tax = float(result.tax_amount)
    return {
        "sale_price": price,
        "sale_tax": tax,
        "sale_net": price - tax,
        # عمولة البيع (053). من غيرها ربح الإذن المباع في الدفتر كان أعلى من ربح
        # حاسبة السوق الثانوي بنفس العمولة.
        "sale_fee": float(result.sale_fee),
    }


def _get_store():
    """بيرجع LedgerStore أو None (ويعرض الخطأ). مفيش بديل محلي."""
    try:
        return ledger.LedgerStore()
    except ledger.LedgerUnavailable as e:
        st.error(
            f"دفتر المحفظة مغلق: قاعدة PostgreSQL غير متاحة ({e}). لم تُحفظ أي بيانات."
        )
        return None


def remember_calculation(face_value, yield_rate, tenor_days, tax_rate, result) -> None:
    """بتتنده من الحاسبة بعد كل حساب ناجح، عشان زر الشراء يعرف آخر حساب."""
    st.session_state[LAST_CALC_KEY] = {
        "face_value": float(face_value),
        "yield_rate": float(yield_rate),
        "tenor_days": int(tenor_days),
        "tax_rate": float(tax_rate),
        "purchase_price": float(result.purchase_price),
        "gross_return": float(result.gross_return),
        "tax_amount": float(result.tax_amount),
    }
    st.session_state["ledger_save_open"] = False


def render_save_to_ledger() -> None:
    """زر "اشتريت هذا الأذن" تحت نتائج الحاسبة الأساسية."""
    calc = st.session_state.get(LAST_CALC_KEY)
    flash = st.session_state.pop("ledger_flash", None)
    if flash:
        notify("success", flash)
    if not calc:
        return

    if st.button(
        prepare_arabic_text("تسجيل شراء هذا الإذن 🛒"),
        key="ledger_buy_button",
        width="stretch",
        disabled=db_access.read_only_mode(),
        help=db_access.READ_ONLY_MESSAGE if db_access.read_only_mode() else None,
    ):
        st.session_state["ledger_save_open"] = True

    if not st.session_state.get("ledger_save_open"):
        return

    with st.container(border=True):
        _heading("تسجيل الشراء في المحفظة 📒")
        if not ledger_auth.require_auth("save"):
            return
        store = _get_store()
        if store is None:
            return

        issue_default = cairo_now().date()
        with st.expander("تعديل التواريخ والرسوم (اختياري) ✏️"):
            issue = st.date_input(
                "تاريخ الإصدار (يوم تسليم الإذن ودفع المبلغ)",
                value=issue_default,
                key="ledger_issue_date",
            )
            maturity_default = ledger.maturity_from_issue(issue, calc["tenor_days"])
            maturity = st.date_input(
                "تاريخ الاستحقاق (الإصدار + " f"{counted(calc['tenor_days'], 'day')})",
                value=maturity_default,
                key=f"ledger_maturity_{issue}",
            )
            c1, c2 = st.columns(2)
            with c1:
                redemption_fee = st.number_input(
                    "رسم الاستحقاق (تقدير)",
                    min_value=0.0,
                    value=ledger.estimate_redemption_fee(calc["face_value"]),
                    step=50.0,
                    key=f"ledger_redemption_fee_{int(calc['face_value'])}",
                    help="1 في الألف بحد أقصى 1000 جنيه (حسب جدول الرسوم، غير مؤكد من كشف الحساب).",
                )
            with c2:
                custody_fee = st.number_input(
                    "رسم الحفظ (تقدير)",
                    min_value=0.0,
                    value=ledger.estimate_custody_fee(
                        calc["face_value"], calc["tenor_days"]
                    ),
                    step=10.0,
                    key=f"ledger_custody_fee_{int(calc['face_value'])}_{calc['tenor_days']}",
                    help="0.02% سنويًا. لم يُتحقق بعد من خصمه فعليًا.",
                )
            purchase_fee = st.number_input(
                "رسم الشراء (تقدير)",
                min_value=0.0,
                value=ledger.estimate_purchase_fee(calc["face_value"]),
                step=10.0,
                key=f"ledger_purchase_fee_{int(calc['face_value'])}",
                help="2.5 لكل 10 آلاف بحد أقصى 1000 جنيه (حسب جدول الرسوم). غير مؤكد تطبيقه "
                "على الإصدار الأولي.",
            )
            note = st.text_input(
                "ملاحظة (اختياري)",
                key="ledger_note",
                max_chars=C.LEDGER_NOTE_MAX_CHARS,
            )

        if st.button("احفظ في المحفظة 💾", key="ledger_save_confirm", type="primary"):
            if maturity <= issue:
                notify(
                    "error",
                    "يجب أن يكون تاريخ الاستحقاق بعد تاريخ الإصدار.",
                )
                return
            # نفس القاعدة اللي في الـAPI: الاستحقاق = الإصدار + الأجل في حدود
            # الطيء المعروف (336/357 كـ364)، والتناقض الكبير بيترفض برسالة.
            tenor_for_check = int(
                calc.get("tenor_days") or st.session_state.get("tenor", 0) or 0
            )
            if tenor_for_check:
                problem = ledger.maturity_problem(issue, tenor_for_check, maturity)
                if problem:
                    notify("error", problem)
                    return
            try:
                new_id = store.add(
                    {
                        "created_on": cairo_now().date(),
                        **calc,
                        "issue_date": issue,
                        "maturity_date": maturity,
                        "purchase_fee": purchase_fee,
                        "redemption_fee": redemption_fee,
                        "custody_fee": custody_fee,
                        "fees_confirmed": False,
                        "confirmed_fields": "",
                        "note": (note or "")[: C.LEDGER_NOTE_MAX_CHARS] or None,
                    }
                )
            except Exception as e:  # noqa: BLE001
                logger.error("ledger save failed: %s", type(e).__name__)
                if "LEDGER_MAX_ROWS" in str(e):
                    notify(
                        "error",
                        "بلغت المحفظة الحد الأقصى لعدد الأذون. لم يُسجَّل شيء.",
                    )
                else:
                    notify("error", "تعذّر الحفظ. لم يُسجَّل شيء.")
                return
            st.session_state["ledger_save_open"] = False
            st.session_state["ledger_flash"] = (
                f"تم تسجيل الإذن في المحفظة{_new_bill_label(store, new_id)}."
            )
            st.rerun()


def _new_bill_label(store, new_id) -> str:
    """رقم الأذن الجديد بين الأذون الموجودة فعلاً (مش عداد القاعدة)."""
    try:
        for r in ledger.number_rows(store.list_all()):
            if r["id"] == new_id:
                return f" (رقم {r['no']})"
    except Exception as e:  # noqa: BLE001
        logger.error("ledger number read failed: %s", type(e).__name__)
    return ""


def _rows_dataframe(rows) -> pd.DataFrame:
    out = []
    for r in rows:
        rn = ledger.realized_net(r)
        out.append(
            {
                "#": ledger.display_no(r),
                "الحالة": (
                    "نزلت الفلوس"
                    if ledger.is_settled(r)
                    else "مباع (تقدير)" if ledger.is_sold(r) else "مفتوح"
                ),
                "القيمة الاسمية": r["face_value"],
                "الأجل (يوم)": r["tenor_days"],
                "العائد %": r["yield_rate"],
                "الإصدار (رسمي)": r["issue_date"],
                "الاستحقاق (رسمي)": r["maturity_date"],
                "الضريبة %": r["tax_rate"],
                "الضريبة (تقدير)": ledger.round2(r["tax_amount"]),
                "الرسوم المعروفة": ledger.round2(ledger.known_fees_total(r)),
                "مؤكدة من الكشف؟": "نعم" if ledger.fees_complete(r) else "لا (تقدير)",
                "صافي متوقع (تقدير)": ledger.round2(ledger.expected_net(r)),
                "إيداع المبلغ (كشف)": r["actual_credit_date"],
                "صافي محقق (كشف)": None if rn is None else ledger.round2(rn),
            }
        )
    df = pd.DataFrame(out)
    # الأهم أولًا (على اليمين في العربي)، عشان الموبايل يعرض المهم من غير سحب
    first = ["#", "الحالة", "القيمة الاسمية", "الاستحقاق (رسمي)", "صافي متوقع (تقدير)"]
    return df[first + [c for c in df.columns if c not in first]]


def render_sale_to_ledger(inputs, result) -> None:
    """زر "بعت هذا الأذن" تحت نتائج حاسبة البيع الثانوي: بيسجل البيع على أذن مفتوح في المحفظة."""
    flash = st.session_state.pop("ledger_flash_sale", None)
    if flash:
        notify("success", flash)
    if not inputs or result is None:
        return
    if st.button(
        "تسجيل بيع هذا الإذن في المحفظة 🛒",
        key="ledger_sell_button",
        width="stretch",
    ):
        st.session_state["ledger_sale_open"] = True
    if not st.session_state.get("ledger_sale_open"):
        return
    with st.container(border=True):
        _heading("تسجيل بيع في السوق الثانوي 📒")
        if not ledger_auth.require_auth("sale"):
            return
        store = _get_store()
        if store is None:
            return
        try:
            open_rows = [
                r
                for r in ledger.number_rows(store.list_all())
                if not ledger.is_settled(r) and not ledger.is_sold(r)
            ]
        except Exception as e:  # noqa: BLE001
            logger.error("ledger read failed: %s", type(e).__name__)
            st.error("تعذر قراءة الدفتر.")
            return
        if not open_rows:
            st.info(
                "لا توجد أذون مفتوحة في المحفظة. سجّل الشراء أولًا من الحاسبة الأساسية."
            )
            return
        by_id = {r["id"]: r for r in open_rows}
        sel = st.selectbox(
            "أي إذن تم بيعه؟",
            options=list(by_id),
            format_func=lambda i: (
                f"#{ledger.display_no(by_id[i])} • {by_id[i]['face_value']:,.0f} • "
                f"{counted(by_id[i]['tenor_days'], 'day')}"
            ),
            key="ledger_sale_select",
        )
        st.caption(
            f"الإصدار {format_date(by_id[sel]['issue_date'])} • "
            f"الاستحقاق {format_date(by_id[sel]['maturity_date'])}"
        )
        sold_on = st.date_input(
            "تاريخ البيع", value=cairo_now().date(), key="ledger_sold_on"
        )
        st.caption(
            f"سيُسجَّل سعر البيع {format_currency(result.sale_price)} وصافي بعد الضريبة "
            f"{format_currency(sale_fields(result)['sale_net'])} كتقدير حتى تؤكده من كشف الحساب."
        )
        # أرقام البيع اتحسبت في حاسبة البيع الثانوي، والكتابة بتحصل على الإذن المختار:
        # لازم نتأكد إنهم نفس الإذن قبل أي حفظ.
        # تاريخ الشراء اللي الحاسبة حسبت عليه: تاريخ البيع (النهارده) ناقص أيام
        # الاحتفاظ. بيقارن بإصدار الإذن المختار جوه sale_matches_bill.
        implied_purchase = cairo_now().date() - timedelta(
            days=int(getattr(inputs, "holding_days", 0) or 0)
        )
        mismatch = ledger.sale_matches_bill(inputs, by_id[sel], implied_purchase)
        if mismatch:
            st.warning(mismatch)
        # تاريخ البيع برضه: قبل الإصدار أو بعد الاستحقاق مش بيع في السوق الثانوي.
        date_problem = ledger.sale_date_problem(sold_on, by_id[sel])
        if date_problem:
            notify("error", date_problem)
        if st.button(
            "سجّل البيع 💾",
            key="ledger_sale_confirm",
            type="primary",
            disabled=bool(mismatch) or bool(date_problem),
        ):
            if (
                mismatch or date_problem
            ):  # حماية تانية: حتى لو الزرار اتفعّل، مفيش كتابة
                notify("error", mismatch or date_problem)
                return
            try:
                store.update_row(
                    sel,
                    {
                        "sold_on": sold_on,
                        **sale_fields(result),
                        # نسخة الصف اللي الشاشة قرأته: البيع مايتكتبش فوق تعديل
                        # أحدث حصل في الوقت اللي بين العرض والضغط (٢٧).
                        "version": by_id[sel].get("version"),
                    },
                )
            except ledger.VersionConflict as e:
                logger.warning("ledger sale refused, version moved: %s", e)
                notify("error", str(e))
                return
            except Exception as e:  # noqa: BLE001
                logger.error("ledger sale failed: %s", type(e).__name__)
                notify("error", "تعذّر الحفظ. لم يُسجَّل شيء.")
                return
            st.session_state["ledger_sale_open"] = False
            st.session_state["ledger_flash_sale"] = (
                f"تم تسجيل بيع الإذن #{ledger.display_no(by_id[sel])}."
            )
            st.rerun()


_TIMELINE_CSS = """
<style>
.tl-wrap{display:flex;flex-direction:column;gap:.55rem;margin:.4rem 0 1rem}
.tl-row{display:grid;grid-template-columns:7.5rem 1fr 11rem;gap:.75rem;align-items:center;
 background:var(--surface-color);border:1px solid var(--surface-border);border-radius:12px;padding:.55rem .8rem}
.tl-name{font-weight:600;color:var(--text-primary);font-size:.9rem}
.tl-name small{display:block;color:var(--text-muted);font-weight:400}
.tl-track{position:relative;height:.9rem;border-radius:999px;background:var(--surface-color-alt);
 border:1px solid var(--surface-border);overflow:hidden}
.tl-fill{height:100%;border-radius:999px}
.tl-dates{display:flex;justify-content:space-between;color:var(--text-muted);font-size:.72rem;margin-top:.2rem}
.tl-cmp{text-align:center;font-size:.74rem;margin-top:.2rem;color:var(--text-muted)}
.tl-cmp-better{color:var(--color-success-text)} .tl-cmp-weaker{color:var(--color-warning-text)}
.tl-status{text-align:center;white-space:nowrap;font-size:.8rem;font-weight:600;border-radius:999px;padding:.2rem .5rem;border:1px solid}
.tl-open .tl-fill{background:var(--color-primary)} .tl-open .tl-status{color:var(--color-primary-light);border-color:var(--color-primary)}
.tl-near .tl-fill{background:var(--color-warning)} .tl-near .tl-status{color:var(--color-warning-text);border-color:var(--color-warning)}
.tl-overdue .tl-fill{background:var(--color-danger)} .tl-overdue .tl-status{color:var(--color-danger-text);border-color:var(--color-danger)}
.tl-settled .tl-fill{background:var(--color-success)} .tl-settled .tl-status{color:var(--color-success-text);border-color:var(--color-success)}
.tl-sold .tl-fill{background:var(--color-secondary)} .tl-sold .tl-status{color:var(--color-secondary-light);border-color:var(--color-secondary)}
.tl-legend{display:flex;flex-wrap:wrap;gap:.9rem;color:var(--text-muted);font-size:.8rem;margin-bottom:.3rem}
.tl-dot{display:inline-block;width:.65rem;height:.65rem;border-radius:50%;margin-inline-end:.3rem}
.metric-sub{display:block;margin-top:.35rem;font-size:.85rem;color:var(--text-muted);font-weight:400}
@media (max-width:640px){.tl-row{grid-template-columns:1fr}}
</style>
"""


def _now_ms() -> int:
    """الوقت الحالي (epoch ms) في كل render، من غير كاش."""
    return int(time.time() * 1000)


_COUNTDOWN_JS = """
<script>
(function () {
  var P = window.parent, d;
  try { d = P.document; } catch (e) { return; }
  if (P.__tbCountdown) { P.clearInterval(P.__tbCountdown); }
  function fmt(ms) {
    var neg = ms < 0, mins = Math.floor(Math.abs(ms) / 60000);
    var dd = Math.floor(mins / 1440), hh = Math.floor((mins % 1440) / 60), mm = mins % 60;
    function days(n) {
      if (n === 1) { return "يوم واحد"; }
      if (n === 2) { return "يومان"; }
      return n + (n >= 3 && n <= 10 ? " أيام" : " يومًا");
    }
    if (neg) { return dd ? "تأخّر " + days(dd) + " " + hh + " س" : "تأخّر " + hh + " س " + mm + " د"; }
    if (dd) { return "متبقٍ " + days(dd) + " " + hh + " س " + mm + " د"; }
    return hh ? "متبقٍ " + hh + " س " + mm + " د" : "متبقٍ " + mm + " د";
  }
  function tick() {
    if (d.hidden) { return; }
    var els = d.querySelectorAll(".cd[data-t]"), now = Date.now();
    for (var i = 0; i < els.length; i++) {
      var t = fmt(+els[i].getAttribute("data-t") - now);
      if (els[i].textContent !== t) { els[i].textContent = t; }
    }
  }
  tick();
  P.__tbCountdown = P.setInterval(tick, 15000);
})();
</script>
"""


def render_top_cards(rows) -> None:
    """3 كروت كبيرة: المستثمر، الصافي المتوقع، أقرب استحقاق."""
    t = ledger.top_summary(rows, cairo_now().date())
    nearest = t["nearest"]
    if nearest is None:
        nearest_value, nearest_sub = "—", "لا توجد أذون مفتوحة"
    else:
        nearest_value = ledger.countdown_html(nearest["maturity_date"], _now_ms())
        nearest_sub = (
            f"{format_date(nearest['maturity_date'])} • "
            f"{format_currency(nearest['face_value'])}"
        )
    c1, c2, c3 = st.columns(3)
    cards = [
        (
            c1,
            "blue",
            (
                "إجمالي المستثمر (أذون مفتوحة)"
                if t["invested_confirmed_count"] == t["open_count"]
                else "إجمالي المستثمر (تقدير)"
            ),
            format_currency(t["invested"]),
            f"{counted(t['open_count'], 'bill', zero='لا توجد أذون مفتوحة')} • قيمة اسمية "
            f"{format_currency(t['face_open'])} • مؤكد من كشف الحساب "
            f"{t['invested_confirmed_count']} من {t['open_count']}",
        ),
        (
            c2,
            "green-dark",
            "الربح الصافي المتوقع (تقدير)",
            format_currency(t["expected_net"]),
            "بعد الضريبة والرسوم التقديرية",
        ),
        (c3, "yellow", "أقرب استحقاق", nearest_value, nearest_sub),
    ]
    for col, color, title, value, sub in cards:
        _card(col, color, title, value, sub)


def render_timeline(rows) -> None:
    """خط زمني: شريط لكل أذن من الإصدار للاستحقاق، ملوّن بحالته."""
    items, hidden = ledger.cap_timeline(ledger.timeline_items(rows, cairo_now().date()))
    colors = {
        ledger.STATUS_OPEN: "var(--color-primary)",
        ledger.STATUS_NEAR: "var(--color-warning)",
        ledger.STATUS_OVERDUE: "var(--color-danger)",
        ledger.STATUS_SETTLED: "var(--color-success)",
        ledger.STATUS_SOLD: "var(--color-secondary)",
    }
    legend = "".join(
        f"<span><span class='tl-dot' style='background:{colors[k]}'></span>{v}</span>"
        for k, v in ledger.STATUS_LABELS.items()
    )
    html = [
        _TIMELINE_CSS,
        f"<div class='tl-legend'>{legend}</div><div class='tl-wrap'>",
    ]
    sessions = mc.prepare_sessions(StateManager.get("historical_df", pd.DataFrame()))
    for i in items:
        cmp_ = mc.compare_bill(
            sessions, i["tenor_days"], i["yield_rate"], i["issue_date"]
        )
        cmp_cls = cmp_["status"]
        cmp_line = f"<div class='tl-cmp tl-cmp-{cmp_cls}'>{mc.bill_line(cmp_)}</div>"
        if i["status"] == ledger.STATUS_SETTLED:
            label = "تم استلام المبلغ"
        elif i["status"] == ledger.STATUS_SOLD:
            label = "تم البيع"
        else:
            label = ledger.countdown_html(i["maturity_date"], _now_ms())
        html.append(
            f"<div class='tl-row tl-{i['status']}'>"
            f"<div class='tl-name'>#{i['no']} • {counted(i['tenor_days'], 'day')}"
            f"<small>{format_currency(i['face_value'])}</small></div>"
            f"<div><div class='tl-track'><div class='tl-fill' style='width:{i['pct']}%'></div></div>"
            f"<div class='tl-dates'><span>{isolate_ltr(format_date(i['issue_date']))}</span>"
            f"<span>{isolate_ltr(format_date(i['maturity_date']))}</span></div>"
            f"{cmp_line}</div>"
            f"<div class='tl-status'>{label}</div></div>"
        )
    html.append("</div>")
    st.markdown("".join(html), unsafe_allow_html=True)
    if hidden:
        st.caption(
            f"مخفي {hidden} من الأذون القديمة في الخط الزمني. كلها في الجدول وفي ملف CSV."
        )


_CENTER_CSS = """
<style>
.pf-h{text-align:center;font-size:1.25rem;font-weight:700;color:var(--text-primary);margin:1.4rem 0 .6rem}
[data-testid="stSelectbox"] div[data-baseweb="select"] > div{justify-content:center}
[data-testid="stSelectbox"] div[data-baseweb="select"] > div > div:first-child{flex:1 1 auto;justify-content:center;text-align:center;display:flex}
[data-testid="stSelectbox"] [data-baseweb="select"] div[value],[data-testid="stSelectbox"] [data-baseweb="select"] input{text-align:center}
[data-testid="stFormSubmitButton"]{display:flex;justify-content:center}
.stButton,.stDownloadButton{display:flex;justify-content:center}
.metric-card .metric-sub{text-align:center}
/* ستريمليت 1.65: الخانة المقفولة input والقائمة بصفوف ارتفاعها ثابت، فلف النص مش ممكن.
   عشان كده اسم الأذن قصير (رقم • قيمة • أجل) والتواريخ في السطر اللي تحته. أي نص أطول بيتقطع بـ ... */
[data-testid="stSelectbox"] input{text-overflow:ellipsis;text-align:center}
[role="listbox"] [role="option"]{overflow:hidden;text-overflow:ellipsis;justify-content:center;text-align:center}
</style>
"""


def _heading(text: str) -> None:
    st.markdown(f"<div class='pf-h'>{text}</div>", unsafe_allow_html=True)


def _card(col, color: str, title: str, value: str, sub: str) -> None:
    sub_html = f"<span class='metric-sub'>{sub}</span>" if sub else ""
    col.markdown(
        f"<div class='metric-card {color}'><span class='metric-title'>{title}</span>"
        f"<span class='metric-value'>{value}</span>{sub_html}</div>",
        unsafe_allow_html=True,
    )


def _show_table(df: pd.DataFrame) -> None:
    if len(df) > C.LEDGER_TABLE_MAX_ROWS:
        st.caption(
            f"يعرض الجدول أحدث {C.LEDGER_TABLE_MAX_ROWS} من {len(df)}. "
            "الدفتر كامل في ملف CSV."
        )
        df = df.head(C.LEDGER_TABLE_MAX_ROWS)
    st.caption("اسحب الجدول يمينًا ويسارًا إذا كانت هناك أعمدة إضافية.")
    date_cols = {"الإصدار (رسمي)", "الاستحقاق (رسمي)", "إيداع المبلغ (كشف)"}
    money_cols = {
        "القيمة الاسمية",
        "الضريبة (تقدير)",
        "الرسوم المعروفة",
        "صافي متوقع (تقدير)",
        "صافي محقق (كشف)",
    }
    cfg = {}
    for c in df.columns:
        if c in date_cols:
            cfg[c] = st.column_config.DateColumn(
                alignment="center", format="DD/MM/YYYY"
            )
        elif c in money_cols:
            cfg[c] = st.column_config.NumberColumn(alignment="center", format="%,.2f")
        elif c == "الأجل (يوم)":
            cfg[c] = st.column_config.NumberColumn(alignment="center", format="%,d")
        else:
            cfg[c] = st.column_config.Column(
                alignment="center", width="small" if c == "الحالة" else None
            )
    st.dataframe(
        style_table_text(df), width="stretch", hide_index=True, column_config=cfg
    )


def _render_statement_confirmation(store, sel, r) -> None:
    """
    كل قيمة من كشف الحساب ليها زر "تأكيد القيمة" تحتها. القيمة المعروضة تقدير لحد ما
    تتأكد. الربح المحقق مابيتحسبش إلا لما كل القيم المطلوبة تتأكد.
    """
    st.caption(
        "الأرقام هنا معبأة مقدمًا بالتقدير. قارنها بكشف حسابك، وعدّلها إن اختلفت، "
        "ثم اضغط «تأكيد القيمة» تحت كل رقم. لا يُحتسب الرقم من الكشف إلا بعد التأكيد."
    )
    est_fees = ledger.known_fees_total(r)
    sale_proceeds = r["sale_price"] if ledger.is_sold(r) else None
    # (مفتاح، نوع الحقل، القيمة المبدئية التقديرية، خطوة)
    fields = [
        ("purchase_debit_date", "date", r["issue_date"], None),
        ("purchase_debit", "money", float(r["purchase_price"]), 100.0),
        ("credit_date", "date", r["maturity_date"], None),
        (
            "proceeds",
            "money",
            float(sale_proceeds if sale_proceeds is not None else r["face_value"]),
            100.0,
        ),
        ("tax", "money", float(r["tax_amount"]), 10.0),
        ("fees", "money", float(est_fees), 10.0),
    ]
    done = ledger.confirmed_fields(r)
    for key, kind, estimate, step in fields:
        col, label = ledger.CONFIRM_FIELDS[key]
        saved = r.get(col)
        initial = saved if (key in done and saved is not None) else estimate
        wkey = f"ledger_f_{sel}_{key}"
        with st.container(border=True):
            if kind == "date":
                value = st.date_input(label, value=initial, key=wkey)
            else:
                value = st.number_input(
                    label,
                    min_value=0.0,
                    value=float(initial),
                    step=step,
                    key=wkey,
                )
            status = ledger.field_status(r, key, value)
            if status == "confirmed":
                st.success("✅ مؤكد من كشف الحساب")
            elif status == "changed":
                if saved is None:
                    # متأكد من غير رقم محفوظ: مفيش قيمة قديمة نعرضها في التحذير
                    st.warning(
                        "القيمة دي متأكدة من غير رقم محفوظ. "
                        "اضغط «تأكيد القيمة» لحفظ القيمة اللي شايفها."
                    )
                else:
                    shown = (
                        isolate_ltr(format_date(saved))
                        if kind == "date"
                        else f"{saved:,.2f}"
                    )
                    st.warning(
                        f"غيّرت الرقم بعد التأكيد. المؤكد المحفوظ ما زال {shown}. "
                        "اضغط «تأكيد القيمة» لحفظ القيمة الجديدة."
                    )
            else:
                st.info("تقدير (لم يُؤكَّد من كشف الحساب بعد)")
            if status != "confirmed" and st.button(
                "تأكيد القيمة",
                key=f"ledger_c_{sel}_{key}",
                width="stretch",
            ):
                try:
                    store.update_row(
                        sel,
                        ledger.confirm_field_update(
                            r, key, value if kind == "date" else float(value)
                        ),
                    )
                except ledger.VersionConflict as e:
                    logger.warning("ledger confirm refused, version moved: %s", e)
                    notify("error", str(e))
                    return
                except Exception as e:  # noqa: BLE001
                    logger.error("ledger confirm failed: %s", type(e).__name__)
                    notify(
                        "error",
                        "تعذّر الحفظ (قاعدة البيانات غير متاحة). لم يتغيّر شيء.",
                    )
                    return
                ledger_auth.rerun_here()
    missing = [
        ledger.CONFIRM_FIELDS[k][1] for k in ledger.REQUIRED_FOR_PROFIT if k not in done
    ]
    if missing:
        st.warning(
            "لن يُحتسب الربح المحقق حتى تُؤكَّد كل القيم. المتبقي: "
            + "، ".join(missing)
        )
    else:
        st.success("كل القيم مؤكدة، والربح المحقق لهذا الإذن محتسب من كشف الحساب.")


def render_portfolio() -> None:
    """قسم "محفظتي": محمي بكلمة مرور."""
    st.markdown(_CENTER_CSS, unsafe_allow_html=True)
    if not ledger_auth.require_auth("portfolio"):
        return
    store = _get_store()
    if store is None:
        return

    # وضع الطوارئ: كل الأرقام بتتعرض، وأي زرار بيكتب بيتقفل. البانر ظاهر فوق
    # عشان محدش يفتكر إن الحفظ اشتغل وهو متوقف.
    read_only = db_access.read_only_mode()
    if read_only:
        notify("error", db_access.READ_ONLY_MESSAGE)

    flash_del = st.session_state.pop("ledger_flash_del", None)
    if flash_del:
        notify("success", flash_del)

    _, mid, _ = st.columns([2, 1, 2])
    with mid:
        if st.button("خروج 🚪", key="ledger_logout", width="stretch"):
            ledger_auth.logout()
            ledger_auth.rerun_page()

    # رقم نسخة الدفتر: بيتغير مع كل كتابة (إضافة، تعديل، نقل للمهملات)، فالتطبيق
    # والموقع يقدر أي حد فيهم يشوف إن نسخته قديمة بدل ما يقارن أرقام بالعين.
    try:
        stamp = store.version_stamp()
    except Exception as e:  # noqa: BLE001
        logger.warning("could not read the ledger version: %s", type(e).__name__)
        stamp = None
    if stamp:
        st.caption(f"رقم نسخة الدفتر {isolate_ltr(str(stamp))}")

    try:
        rows = ledger.number_rows(store.list_all())
    except Exception as e:  # noqa: BLE001
        logger.error("ledger read failed: %s", type(e).__name__)
        st.error("تعذر قراءة الدفتر.")
        return

    if not rows:
        st.info(
            "الدفتر فارغ. احسب إذنًا من الحاسبة الأساسية ثم اضغط "
            "«تسجيل شراء هذا الإذن»."
        )
        return

    s = ledger.summarize(rows, cairo_now().date())
    render_top_cards(rows)
    _heading("الخط الزمني للأذون")
    render_timeline(rows)
    components.html(_COUNTDOWN_JS, height=0)

    years = sorted({ledger.period_date(r).year for r in rows}, reverse=True)
    _heading("التقرير السنوي / النصف سنوي")
    if len(years) <= 8:  # أزرار أفقية في النص (أنضف وأسهل على الموبايل)
        year = st.radio("السنة", years, horizontal=True, key="ledger_report_year")
    else:
        year = st.selectbox("السنة", years, key="ledger_report_year")
    period = st.radio(
        "الفترة",
        ["السنة كلها", "النصف الأول (يناير-يونيو)", "النصف الثاني (يوليو-ديسمبر)"],
        horizontal=True,
        key="ledger_report_period",
    )
    half = None if period == "السنة كلها" else (1 if "الأول" in period else 2)
    rep = ledger.annual_report(rows, year, half)
    plabel = (
        str(year)
        if half is None
        else f"{year} ({'النصف الأول' if half == 1 else 'النصف الثاني'})"
    )
    _heading(f"الأذون المستحقة في {plabel} ({len(rep.entered)})")
    if rep.entered:
        _show_table(_rows_dataframe(rep.entered))
    else:
        st.caption("لا توجد أذون مسجلة في هذه السنة.")
    with st.container(border=True):
        _heading(
            f"الربح المحقق في {plabel} (من كشف الحساب فقط، "
            f"{counted(rep.count, 'bill', zero='لم يُسجَّل أي إذن')})"
        )
        r1, r2, r3, r4 = st.columns(4)
        for col, color, title, val in (
            (r1, "blue", "العائد الإجمالي", rep.gross),
            (r2, "yellow", "الضرائب المدفوعة", rep.tax),
            (r3, "purple", "رسوم البنك", rep.fees),
            (r4, "green-dark", "الصافي النهائي", rep.net),
        ):
            _card(col, color, title, format_currency(val), "")
        st.caption(
            "يُحتسب الإذن في الفترة التي يقع فيها تاريخ استحقاقه (والمباع قبل "
            "الاستحقاق بتاريخ البيع)، حتى لو سُجّل في سنة سابقة."
        )
    if rep.realized_missing_numbers:
        st.warning(
            f"{counted(rep.realized_missing_numbers, 'bill')} استحقاقها في "
            f"{plabel} وأرقام كشفها ناقصة، لذلك لا تُحتسب في الصافي."
        )
    if rep.open_from_year:
        st.info(
            f"{counted(len(rep.open_from_year), 'bill')} استحقاقها في {plabel} "
            f"ما زالت مفتوحة. صافيها المتوقع (تقدير، غير محتسب أعلاه): "
            f"{format_currency(rep.open_expected_net)}"
        )
    if s.unsettled_past_maturity:
        st.warning(
            f"{counted(s.unsettled_past_maturity, 'bill')} تجاوزت تاريخ "
            "استحقاقها ولم تُسجَّل أرقام كشفها بعد. سجّلها أدناه لتُحتسب في "
            "الربح المحقق."
        )
    if s.unconfirmed_fee_rows:
        st.caption(
            "الرسوم في الصفوف غير المؤكدة تقديرية، ورسم الشراء غير المعروف "
            "غير محتسب."
        )

    _show_table(_rows_dataframe(rows))

    _heading("تصدير نسخة (CSV)")
    e1, e2 = st.columns(2)
    stamp = cairo_now().strftime("%Y%m%d")
    e1.download_button(
        "تحميل الدفتر كاملًا (CSV) ⬇️",
        data=("\ufeff" + ledger.rows_to_csv(rows)).encode("utf-8"),
        file_name=f"tbill_ledger_{stamp}.csv",
        mime="text/csv",
        key="ledger_csv_all",
        width="stretch",
    )
    e2.download_button(
        f"تحميل تقرير {plabel} (CSV) ⬇️",
        data=("\ufeff" + ledger.report_to_csv(rep)).encode("utf-8"),
        file_name=f"tbill_report_{ledger.period_label(year, half).replace(' ', '_')}.csv",
        mime="text/csv",
        key="ledger_csv_report",
        width="stretch",
    )

    _heading("تأكيد من كشف الحساب / تعديل / حذف")
    by_id = {r["id"]: r for r in rows}
    sel = st.selectbox(
        "اختر الإذن",
        options=list(by_id.keys()),
        format_func=lambda i: (
            f"#{ledger.display_no(by_id[i])} • {by_id[i]['face_value']:,.0f} • "
            f"{counted(by_id[i]['tenor_days'], 'day')}"
        ),
        key="ledger_select",
    )
    r = by_id[sel]
    st.caption(
        f"الإصدار {format_date(r['issue_date'])} • "
        f"الاستحقاق {format_date(r['maturity_date'])} • "
        f"نسخة الإذن {isolate_ltr(str(r.get('version') or 1))}"
    )

    with st.expander("الحركات المتوقعة على الحساب (تقدير تلقائي) 🧾"):
        tl = pd.DataFrame(ledger.expected_timeline(r)).rename(
            columns={"date": "التاريخ", "item": "البند", "amount": "المبلغ"}
        )
        st.dataframe(style_table_text(tl), width="stretch", hide_index=True)
        st.caption("التواريخ والمبالغ تقديرية. المرجع هو كشف حسابك.")

    _render_statement_confirmation(store, sel, r)

    with st.expander("نقل هذا الأذن إلى المهملات 🗑️"):
        # النص بيقول اللي بيحصل فعلًا: الحذف من هنا ناعم (٣٠ يوم في المهملات،
        # والاسترداد من التطبيق)، والحذف النهائي بعد كده في الخادم.
        st.caption(
            "الإذن بيتنقل إلى المهملات ٣٠ يومًا وتقدر ترجّعه من التطبيق، "
            "وبعدها بيتحذف نهائيًا."
        )
        sure = st.checkbox("أؤكد رغبتي في نقله", key=f"ledger_del_ok_{sel}")
        if st.button(
            "انقل إلى المهملات",
            key=f"ledger_del_{sel}",
            disabled=not sure or db_access.read_only_mode(),
        ):
            try:
                store.delete_row(sel)
            except ledger.LedgerUnavailable as e:
                notify("error", str(e))
                return
            except Exception as e:  # noqa: BLE001
                logger.error("ledger delete failed: %s", type(e).__name__)
                notify(
                    "error",
                    "تعذّر النقل إلى المهملات (قاعدة البيانات غير متاحة). لم يتغير شيء.",
                )
                return
            st.session_state["ledger_flash_del"] = (
                f"تم نقل الإذن #{ledger.display_no(r)} إلى المهملات (٣٠ يومًا)."
            )
            ledger_auth.rerun_here()


# نسخة fragment: الضغط على أي زرار جوه القسم بيعيد رسم القسم ده بس مش الصفحة كلها
render_portfolio_fragment = st.fragment(render_portfolio)
