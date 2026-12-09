"""اختبارات جدول تبويب قاعدة البيانات في اللوحة.

الجدول HTML مش شبكة Streamlit: أربعة أعمدة بالعربي وتحتها الاسم التقني،
والتواريخ يوم/شهر/سنة، وساعة السحب تحت تاريخها بتوقيت القاهرة.
"""

import os
import re

import pandas as pd
import pytest

import secret_admin_panel as sap

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


def _frame():
    return pd.DataFrame(
        {
            "session_date": ["06/12/2026", "29/11/2026"],
            "tenor": [364, 91],
            "yield": [26.1967, 24.8886],
            "scrape_date": [
                pd.Timestamp("2026-12-05 12:05", tz="UTC"),
                pd.Timestamp("2026-11-28 12:02", tz="UTC"),
            ],
            # عمود الحسابات الداخلي: نسخة من الأجل، ومش جزء من عرض الجدول
            "actual_days": [364, 91],
        }
    )


def test_table_has_the_four_display_columns_in_mockup_order():
    html = sap._panel_table_html(_frame())
    assert html.count("<th ") == 4
    keys = re.findall(r"admin-db-key'>([^<]+)<", html)
    assert keys == ["session_date", "tenor", "yield", "scrape_date"]
    titles = re.findall(r"admin-db-head'>([^<]+)<", html)
    assert titles == ["تاريخ الجلسة", "الأجل (يوم)", "العائد %", "تاريخ السحب"]


def test_actual_days_column_is_not_shown():
    html = sap._panel_table_html(_frame())
    assert "actual_days" not in html
    # ولا الأرقام بتتكرر في عمود خامس
    first_row = html.split("<tbody>")[1].split("</tr>")[0]
    assert first_row.count("<td") == 4


def test_session_dates_stay_day_first_even_below_the_thirteenth():
    # 06/12 يوم 6 ديسمبر، مش 12 يونيو: الاستنتاج الافتراضي في pandas كان بيقلبها
    assert sap._panel_date("06/12/2026") == "06/12/2026"
    assert sap._panel_date("12/03/2026") == "12/03/2026"
    assert sap._panel_date("29/11/2026") == "29/11/2026"
    # أي نص مش تاريخ بيرجع زي ما هو بدل ما يختفي
    assert sap._panel_date("غير معروف") == "غير معروف"


def test_scrape_date_carries_the_cairo_time_under_it():
    day, clock = sap._panel_stamp(pd.Timestamp("2026-12-05 12:05", tz="UTC"))
    assert day == "05/12/2026"
    assert clock == "2:05 م"  # 12:05 UTC = 2:05 عصرًا بتوقيت القاهرة (UTC+2 شتاءً)
    html = sap._panel_table_html(_frame())
    assert "admin-db-time'>2:05 م<" in html


def test_values_are_formatted_like_the_rest_of_the_app():
    html = sap._panel_table_html(_frame())
    assert ">26.197<" in html  # العائد بثلاث كسور
    assert ">364<" in html
    # الخانة الفاضية بشرطة، مش None
    empty = _frame()
    empty.loc[0, "tenor"] = None
    assert sap.TABLE_EMPTY_CELL in sap._panel_table_html(empty)


def test_cell_text_is_escaped_before_it_reaches_the_html():
    df = _frame()
    df.loc[0, "session_date"] = "<b>06/12/2026</b>"
    html = sap._panel_table_html(df)
    assert "<b>06/12/2026</b>" not in html
    assert "&lt;b&gt;06/12/2026&lt;/b&gt;" in html


def test_csv_export_still_carries_the_full_frame():
    """التصدير مابيتغيرش: كل الأعمدة وكل الصفوف، مش الأربعة المعروضة بس."""
    src = _read("secret_admin_panel.py")
    assert 'csv = data.to_csv(index=False).encode("utf-8")' in src
    assert "_panel_table_html(data.head(50))" in src


def test_stats_band_and_csv_button_sit_inside_the_same_card():
    src = _read("secret_admin_panel.py")
    card = src.split('with st.container(key="admin_db_card"):', 1)[1]
    card = card.split("def _render_telegram_tab", 1)[0]
    assert "render_stat_bar(stats)" in card
    assert "admin_db_footer" in card
    assert "تنزيل CSV" in card


def test_database_query_is_untouched():
    src = _read("secret_admin_panel.py")
    assert "data = self.db_manager.get_all_data()" in src
    assert "self.data_store.get_latest_session_date()" in src


@pytest.mark.parametrize("path", ["css/polish.css", "css/light.css"])
def test_table_styles_exist_in_both_themes(path):
    css = re.sub(r"/\*.*?\*/", "", _read(path), flags=re.DOTALL)
    assert ".admin-db-table" in css
    if path == "css/polish.css":
        # الشريط فوق الجدول ملزوق فيه، والجدول بياخد عرض الكارت كله
        assert ".admin-db-table-wrap" in css
