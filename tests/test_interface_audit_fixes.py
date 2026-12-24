"""اختبارات إصلاحات مراجعة الواجهة (١٠ عيوب): كل عيب له اختبار بيثبت إن السبب اتصلّح.

العيوب من مراجعة الواجهة الكاملة:
1. وضع «فترة محددة» كان بيتجاهل تاريخ البداية اللي المستخدم اختاره.
2. الرسم وحدود التصفية كانوا بيستخدموا scrape_date (يوم قبل الجلسة) بدل session_date.
3. أيام احتفاظ أكبر من الأجل كانت بتطلع رسالة إنجليزية مقصوصة 1×1 بكسل.
4. لينك وزارة المالية في صفحة المساعدة كان 404.
5. حاسبة البيع الثانوي كانت بتعرض 25000 و20.0 بدل 25,000 و20.
6. حقل القيمة الاسمية الفاضي في الحاسبة الأساسية كان بيعرض 25,000 كأنها قيمة.
7. مربعات الاختيار والراديو كانت بأحمر Streamlit الافتراضي (مفيش primaryColor).
8. كلمة مرور فاضية في الدفتر كانت بتقول «كلمة المرور غير صحيحة».
9. أرقام المخطط الشريطي كانت من غير علامة %.
10. رسالة الخطأ كانت بتفضل على الشاشة للأبد.
"""

from datetime import date
from pathlib import Path

import pandas as pd
import pytest
from streamlit.testing.v1 import AppTest

import utils

ROOT = str(Path(__file__).resolve().parent.parent)

_HISTORY_SCRIPT = f"""
import sys
sys.path.insert(0, {ROOT!r})
import pandas as pd
import constants as C
from state_manager import StateManager
from ui.historical_data_view import render_historical_data_view

# تواريخ الجلسات (العطاء). وقت السحب دايمًا يوم قبل الجلسة (22:00 UTC ليلة العطاء)
sessions = ["01/01/2025", "01/03/2026", "01/09/2026", "01/11/2026", "15/11/2026"]
rows = []
for i, session in enumerate(sessions):
    for tenor in (91, 182):
        rows.append(
            {{
                C.TENOR_COLUMN_NAME: tenor,
                C.YIELD_COLUMN_NAME: 25.0 + tenor / 100 + i,
                C.SESSION_DATE_COLUMN_NAME: session,
                C.DATE_COLUMN_NAME: pd.to_datetime(session, format="%d/%m/%Y")
                - pd.Timedelta(days=1),
            }}
        )
StateManager.set("historical_df", pd.DataFrame(rows))
render_historical_data_view()
"""


def _run_history(monkeypatch):
    """يشغّل صفحة البيانات التاريخية ويرجّع (AppTest، الرسوم اللي اترسمت)."""
    import ui.historical_data_view as hv

    figures = []
    monkeypatch.setattr(hv.st, "plotly_chart", lambda fig, **k: figures.append(fig))
    at = AppTest.from_string(_HISTORY_SCRIPT, default_timeout=30).run()
    assert not at.exception
    return at, figures


def _rerun(at, figures):
    """إعادة تشغيل مع تفريغ الرسوم، فـ figures[0] هو رسم «تطور معدلات العائد»."""
    figures.clear()
    at.run()
    assert not at.exception
    return figures


def _chart_dates(fig):
    seen = set()
    for trace in fig.data:
        for value in trace.x:
            seen.add(pd.Timestamp(value).date())
    return seen


def _date_input(at, needle):
    found = [d for d in at.date_input if needle in d.label]
    assert len(found) == 1, [d.label for d in at.date_input]
    return found[0]


def test_custom_range_keeps_chosen_start_date(monkeypatch):
    """العيب ١: «فترة محددة» لازم يحترم تاريخ البداية اللي المستخدم كتبه."""
    at, figures = _run_history(monkeypatch)
    at.radio(key="date_filter_type").set_value("فترة محددة").run()
    assert not at.exception

    start = _date_input(at, "البداية")
    end = _date_input(at, "النهاية")
    start.set_value(date(2026, 11, 15))
    end.set_value(date(2026, 11, 15))
    figures = _rerun(at, figures)
    assert at.warning == []  # فيه بيانات في الفترة المختارة

    # رسم «تطور معدلات العائد» لازم يحتوي تاريخ البداية اللي اخترناه بس
    assert _chart_dates(figures[0]) == {date(2026, 11, 15)}


def test_end_date_reaches_newest_session_date(monkeypatch):
    """العيب ٢: آخر تاريخ في التصفية = أحدث تاريخ جلسة، مش تاريخ السحب اللي قبله."""
    at, figures = _run_history(monkeypatch)
    at.radio(key="date_filter_type").set_value("فترة محددة").run()
    figures = _rerun(at, figures)

    end = _date_input(at, "النهاية")
    assert end.max == date(2026, 11, 15)  # 14/11 هو أقصى scrape_date
    assert end.value == date(2026, 11, 15)
    assert max(_chart_dates(figures[0])) == date(2026, 11, 15)


@pytest.mark.parametrize(
    "mode,expected",
    [
        ("آخر 30 يوم", {date(2026, 11, 1), date(2026, 11, 15)}),
        ("آخر 90 يوم", {date(2026, 9, 1), date(2026, 11, 1), date(2026, 11, 15)}),
        (
            "آخر سنة",
            {date(2026, 3, 1), date(2026, 9, 1), date(2026, 11, 1), date(2026, 11, 15)},
        ),
        (
            "كل البيانات",
            {
                date(2025, 1, 1),
                date(2026, 3, 1),
                date(2026, 9, 1),
                date(2026, 11, 1),
                date(2026, 11, 15),
            },
        ),
    ],
)
def test_relative_date_filters_still_behave(monkeypatch, mode, expected):
    """العيب ٢: الفلاتر النسبية بتحسب من تاريخ الجلسة وبتفضل شغالة زي ما هي."""
    at, figures = _run_history(monkeypatch)
    at.radio(key="date_filter_type").set_value(mode).run()
    figures = _rerun(at, figures)
    assert _chart_dates(figures[0]) == expected


def test_bar_chart_labels_show_percent(monkeypatch):
    """العيب ٩: أرقام المخطط الشريطي بنسبة مئوية زي باقي الرسوم."""
    at, figures = _run_history(monkeypatch)
    at.selectbox[0].set_value("مخطط شريطي").run()
    figures = _rerun(at, figures)
    bars = [t for t in figures[0].data if t.type == "bar"]
    assert bars, "المخطط الشريطي ما اترسمش"
    labels = []
    for trace in bars:
        labels.extend(trace.text or [])
        if trace.texttemplate:
            labels.append(trace.texttemplate)
    assert labels and all("%" in str(label) for label in labels)
    assert all(trace.textposition == "outside" for trace in bars)


_SECONDARY_SCRIPT = f"""
import sys
sys.path.insert(0, {ROOT!r})
import pandas as pd
import constants as C
from state_manager import StateManager
from ui.secondary_sale_calculator import render_secondary_sale_calculator

hist = pd.DataFrame(
    {{
        C.TENOR_COLUMN_NAME: [91, 182, 273, 364],
        C.YIELD_COLUMN_NAME: [25.25, 25.74, 26.30, 26.35],
        C.SESSION_DATE_COLUMN_NAME: ["15/11/2026"] * 4,
        C.DATE_COLUMN_NAME: pd.to_datetime(["2026-11-14"] * 4),
    }}
)
StateManager.set("historical_df", hist)
StateManager.set("df_data", hist)
render_secondary_sale_calculator()
"""


def _run_secondary(monkeypatch):
    import ui.secondary_sale_calculator as sc

    notices = []
    monkeypatch.setattr(
        sc, "notify", lambda level, text, **k: notices.append((level, text))
    )
    at = AppTest.from_string(_SECONDARY_SCRIPT, default_timeout=30).run()
    assert not at.exception
    return at, notices


def test_secondary_holding_days_over_tenor_is_blocked_with_arabic_error(monkeypatch):
    """العيب ٣: أيام احتفاظ >= الأجل: رسالة عربية واضحة + زر التحليل مقفول."""
    at, notices = _run_secondary(monkeypatch)
    holding = at.number_input(key="sec_holding")
    assert holding.max is None  # مفيش max_value بتاع Streamlit تاني
    holding.set_value(91).run()
    assert not at.exception

    errors = [text for level, text in notices if level == "error"]
    assert "أيام الاحتفاظ يجب أن تكون أقل من أجل الإذن الأصلي." in errors
    assert not any("less than" in text or "max_value" in text for text in errors)
    assert at.button(key="sec_analyze").disabled is True


def test_secondary_holding_days_inside_tenor_keeps_analyze_enabled(monkeypatch):
    """العيب ٣: الحالة السليمة (30 يوم من 91) الزر شغال ومفيش رسالة خطأ."""
    at, notices = _run_secondary(monkeypatch)
    at.number_input(key="sec_holding").set_value(30).run()
    assert not at.exception
    assert [n for n in notices if n[0] == "error"] == []
    assert at.button(key="sec_analyze").disabled is False


def test_secondary_face_value_and_tax_match_primary_format(monkeypatch):
    """العيب ٥: 25,000 و20 زي الحاسبة الأساسية، مش 25000 و20.0."""
    at, _ = _run_secondary(monkeypatch)
    assert at.text_input(key="sec_face_value").value == "25,000"
    tax = at.number_input(key="sec_tax")
    assert getattr(tax.proto, "format", "") == "%.0f"
    assert tax.value == 20


def test_primary_empty_face_value_shows_no_placeholder(monkeypatch):
    """العيب ٦: الحقل الفاضي ميعرضش 25,000 كأنها القيمة المكتوبة."""
    from ui import primary_yield_calculator as pc

    script = f"""
import sys
sys.path.insert(0, {ROOT!r})
import pandas as pd
import constants as C
from state_manager import StateManager
from ui.primary_yield_calculator import render_primary_yield_calculator

hist = pd.DataFrame(
    {{
        C.TENOR_COLUMN_NAME: [91, 182],
        C.YIELD_COLUMN_NAME: [25.25, 25.74],
        C.SESSION_DATE_COLUMN_NAME: ["15/11/2026"] * 2,
        C.DATE_COLUMN_NAME: pd.to_datetime(["2026-11-14"] * 2),
    }}
)
StateManager.set("historical_df", hist)
StateManager.set("df_data", hist)
render_primary_yield_calculator()
"""
    at = AppTest.from_string(script, default_timeout=30).run()
    assert not at.exception
    face = at.text_input(key=pc.FACE_VALUE_KEY)
    assert face.placeholder == ""
    assert "25,000" not in (face.placeholder or "")


def test_mof_help_link_is_not_the_dead_one():
    """العيب ٤: لينك وزارة المالية اتغيّر من لينك 404 للصفحة اللي شغالة."""
    src = (Path(ROOT) / "ui" / "help_page.py").read_text(encoding="utf-8")
    assert (
        "https://mof.gov.eg/ar/financial-data/budget-agencies-debt-management/domestic-debt"
        in src
    )
    assert "ar/financial-data/budget-agencies-debt-management" in src


def test_empty_ledger_password_is_not_counted_as_wrong_attempt(monkeypatch):
    """العيب ٨: حقل فاضي = «أدخل كلمة المرور أولًا»، ومش محاولة خاطئة."""
    import ledger_auth

    notices = []
    checked = []
    fails = []
    monkeypatch.setattr(ledger_auth, "is_configured", lambda: True)
    monkeypatch.setattr(ledger_auth, "is_authenticated", lambda: False)
    monkeypatch.setattr(
        ledger_auth, "notify", lambda level, text, **k: notices.append((level, text))
    )
    monkeypatch.setattr(
        ledger_auth, "check_password", lambda p: checked.append(p) or True
    )

    def _fake_login(candidate, engine=None):
        # نفس سلوك site_auth: الحقل الفاضي مش محاولة خاطئة ومابيتحسبش
        if not (candidate or "").strip():
            return ledger_auth.site_auth.LoginResult(
                False, None, "أدخل كلمة المرور أولًا."
            )
        fails.append(1)
        return ledger_auth.site_auth.LoginResult(False, None, "كلمة المرور غير صحيحة.")

    monkeypatch.setattr(ledger_auth.site_auth, "login", _fake_login)

    script = f"""
import sys
sys.path.insert(0, {ROOT!r})
import ledger_auth
ledger_auth.require_auth("t")
"""
    at = AppTest.from_string(script, default_timeout=30).run()
    assert not at.exception
    at.text_input[0].set_value("   ")
    at.button[0].click().run()
    assert not at.exception

    assert notices == [("error", "أدخل كلمة المرور أولًا.")]
    assert checked == [] and fails == []


def test_theme_primary_color_is_the_app_blue_in_both_modes():
    """العيب ٧: أزرق التطبيق بدل أحمر Streamlit الافتراضي، في الوضعين."""
    cfg = (Path(ROOT) / ".streamlit" / "config.toml").read_text(encoding="utf-8")
    light = cfg.split("[theme.light]")[1].split("[")[0]
    dark = cfg.split("[theme.dark]")[1].split("[")[0]
    assert 'primaryColor = "#2563eb"' in light
    assert 'primaryColor = "#2563eb"' in dark


def test_error_toast_auto_dismisses_after_longer_delay(monkeypatch):
    """العيب ١٠: الخطأ بيختفي لوحده، بس بعد مدة أطول من رسالة النجاح."""
    calls = []
    monkeypatch.setattr(utils.st, "html", lambda body, **k: calls.append(body))
    utils.notify("success", "تم")
    utils.notify("error", "فشل")
    ms = lambda h: int(h.split('data-ms="')[1].split('"')[0])  # noqa: E731
    assert ms(calls[0]) == utils.TOAST_SUCCESS_SECONDS * 1000
    assert ms(calls[1]) == utils.TOAST_ERROR_SECONDS * 1000
    assert 0 < utils.TOAST_SUCCESS_SECONDS < utils.TOAST_ERROR_SECONDS
