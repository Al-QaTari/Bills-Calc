"""اختبارات سلوك لوحة الإدارة ورسائل الحالة.

- تبويبات اللوحة fragments: الضغط على زرار بيعيد رسم التبويب بس مش الصفحة كلها.
- ألوان النص المقروءة في صناديق اللوحة وفي الأزرار المقفولة.
- إطار الرسوم البيانية زي باقي الكروت.
- خلفية الصفحة الفاتحة الهادية.
- اختفاء رسائل الحالة لوحدها بعد 15 ثانية من غير rerun.
"""

import os
import re

from tests import support

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def _css(rel):
    return re.sub(r"/\*.*?\*/", "", _read(rel), flags=re.DOTALL)


def test_every_admin_tab_is_a_fragment():
    src = _read("secret_admin_panel.py")
    for name in (
        "_render_system_tab",
        "_render_database_tab",
        "_render_telegram_tab",
        "_render_danger_tab",
    ):
        assert re.search(
            rf"@st\.fragment\s*\n\s*def {name}\(", src
        ), f"{name} لازم يكون fragment"


def test_admin_actions_do_not_force_full_rerun():
    src = _read("secret_admin_panel.py")
    # مسح الكاش مابيعملش rerun كامل؛ بيعيد تحميل الكاش في مكانه، وعلى القاعدة
    assert "AlertManager(engine=" in src
    # مسح كل البيانات بيعيد رسم التبويب بس
    assert 'st.rerun(scope="fragment")' in src
    # فحص انتهاء الجلسة موجود جوه التبويبات
    assert "_panel_still_active" in src


def test_admin_metric_text_is_light_on_dark_box():
    css = _css("css/styles.css")
    block = re.search(r"\.admin-metric\s*\{[^}]*\}", css).group(0)
    assert "background: #0f172a" in block
    assert "color: #f8fafc" in block


def test_disabled_buttons_are_readable_in_light_mode():
    css = _css("css/light.css")
    assert "color: #475569" in css
    assert "color: #f1f5f9" not in css  # كان أبيض على خلفية فاتحة


def test_light_page_background_is_soft_off_white():
    css = _css("css/light.css")
    assert re.search(r"\.stApp\s*\{[^}]*background:\s*#f1f5f9", css)


def test_charts_use_the_card_frame():
    src = _read("ui/historical_data_view.py")
    assert 'st.container(key="yield_trend_card")' in src
    assert 'st.container(key="market_bar_card")' in src
    css = _css("css/styles.css")
    for key in (".st-key-yield_trend_card", ".st-key-market_bar_card"):
        assert key in css
    assert "inset 0 0 0 1.5px" in css  # إطار من غير تغيير في الأبعاد


def test_status_messages_auto_dismiss_without_rerun():
    src = _read("utils.py")
    assert "AUTO_DISMISS_SECONDS = 15" in src
    assert "def load_auto_dismiss_script" in src
    assert "bc-autohide" in src
    assert "stAlertContentError" in src  # الأخطاء مبتتلمسش
    app = _read("app.py")
    assert "load_auto_dismiss_script" in app
    assert "bc-autohide" in _css("css/styles.css")


def _style_in_theme(df, theme_type):
    import utils

    class _Ctx:
        theme = {"type": theme_type}

    real = utils.st.context
    utils.st.context = _Ctx()
    try:
        return utils.style_table_text(df)
    finally:
        utils.st.context = real


def test_table_text_is_darkened_only_in_light_mode_and_none_is_a_dash():
    import pandas as pd

    df = pd.DataFrame({"a": [1.5, None], "b": ["x", None], "c": [1, 2]})
    light = _style_in_theme(df, "light")
    assert hasattr(light, "to_html")  # Styler
    html = light.to_html()
    assert "color: #0f172a" in html
    assert "—" in html and "None" not in html and "nan" not in html
    assert "1.50" in html and "1.500000" not in html  # نفس عرض الأرقام
    dark = _style_in_theme(df, "dark")
    assert isinstance(dark, pd.DataFrame)  # الداكن من غير Styler
    assert dark.loc[1, "a"] == "—" and dark.loc[0, "a"] == "1.50"
    assert df.loc[1, "a"] != df.loc[1, "a"]  # الأصل متغيرش (NaN)


def test_every_dataframe_uses_the_shared_style_helper():
    # الجداول اللي لسه dataframe لازم تعدي على مساعد التنسيق المشترك
    assert _read("ui/portfolio.py").count("style_table_text(") == 2
    # جدولا «افهم السوق» وقاعدة البيانات بقوا HTML عشان يبانوا كاملين على الموبايل،
    # فلونهم من متغيرات الثيم
    hv = _read("ui/historical_data_view.py")
    assert "st.dataframe" not in hv
    assert "table.stats-grid" in _css("css/styles.css")
    panel = _read("secret_admin_panel.py")
    assert "st.dataframe" not in panel
    assert ".admin-db-table" in _css("css/polish.css")


def test_light_theme_text_color_is_set_and_dark_is_pinned_to_1_65_colors():
    cfg = _read(".streamlit/config.toml")
    assert "[theme.light]" in cfg
    assert 'textColor = "#0f172a"' in cfg
    # الوضع الداكن متمسوك على ألوان 1.65 بالضبط: Streamlit 1.68 غيّر افتراضياته
    # (#0E1117 -> #171614 و#262730 -> #2D2B27) فالخلفية كانت هتتغير من غير طلب
    assert "[theme.dark]" in cfg
    assert 'backgroundColor = "#0E1117"' in cfg
    assert 'secondaryBackgroundColor = "#262730"' in cfg
    # مفيش [theme] عام يفرض لون على الوضعين (ده هيلغي وضع الفاتح)
    assert "\n[theme]\n" not in "\n" + cfg


def test_panel_alert_manager_shares_the_database_dedupe(tmp_path):
    """F4: اللوحة والتشغيل المجدول بيتشاركوا نفس جدول sent_alerts، فمفيش تنبيه مرتين."""
    from sqlalchemy import create_engine

    import secret_admin_panel as sap

    engine = create_engine(f"sqlite:///{tmp_path / 'alerts.db'}")
    support.ensure_sent_alerts(engine)
    alert = {
        "tenor": 91,
        "latest_date": "01/12/2026",
        "previous_date": "24/11/2026",
        "change_percent": 0.5,
    }
    first = sap.AlertManager(engine=engine)
    assert first.is_duplicate(alert) is False
    assert first.mark_sent(alert) is True

    # مدير تاني بنفس الطريقة (التشغيل المجدول أو إعادة فتح اللوحة): مش هيبعت تاني
    second = sap.AlertManager(engine=engine)
    assert second.is_duplicate(alert) is True
    assert second.mark_sent(alert) is False
