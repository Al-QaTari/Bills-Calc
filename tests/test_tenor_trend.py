"""اختبارات سطر التغيّر في بطاقات الآجال (مقارنة العائد بالعطاء السابق)."""

import pandas as pd
import pytest

from ui import tenor_trend

CUR = "session_date"


def _row(tenor, yld, session):
    return {"tenor": tenor, "yield": yld, CUR: session}


def _df(*rows):
    return pd.DataFrame([_row(*r) for r in rows])


def test_change_is_positive_when_yield_rises():
    """العائد زاد عن العطاء السابق = دلتا موجبة (أخضر)."""
    current = _df((91, 27.558, "22/11/2026"))
    hist = _df((91, 27.412, "15/11/2026"), (91, 27.000, "08/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {91: 0.146}


def test_change_is_negative_when_yield_falls():
    current = _df((273, 26.758, "22/11/2026"))
    hist = _df((273, 26.900, "15/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {273: -0.142}


def test_change_uses_the_nearest_previous_session_not_the_oldest():
    """المقارنة بالعطاء السابق المباشر، مش بأول عطاء في التاريخ."""
    current = _df((182, 27.192, "19/11/2026"))
    hist = _df((182, 20.000, "01/01/2025"), (182, 27.050, "12/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {182: 0.142}


def test_change_is_zero_when_yield_is_unchanged():
    current = _df((182, 27.192, "19/11/2026"))
    hist = _df((182, 27.192, "12/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {182: 0}


def test_no_previous_auction_gives_none():
    """أجل جديد مالوش عطاء سابق = None (سطر رمادي "لا يوجد عطاء سابق")."""
    current = _df((364, 25.043, "19/11/2026"))
    hist = _df((91, 27.412, "12/11/2026"), (182, 27.050, "12/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {364: None}


def test_sessions_after_the_current_one_are_ignored():
    current = _df((91, 27.558, "22/11/2026"))
    hist = _df((91, 27.900, "29/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {91: None}


def test_empty_history_or_missing_columns_gives_none():
    current = _df((91, 27.558, "22/11/2026"))
    assert tenor_trend.change_vs_previous(current, None) == {91: None}
    assert tenor_trend.change_vs_previous(current, pd.DataFrame()) == {91: None}
    assert tenor_trend.change_vs_previous(current, pd.DataFrame({"tenor": [91]})) == {
        91: None
    }


def test_empty_or_incomplete_current_data_gives_empty_map():
    assert tenor_trend.change_vs_previous(pd.DataFrame(), None) == {}
    assert tenor_trend.change_vs_previous(pd.DataFrame({"tenor": [91]}), None) == {}


def test_unknown_session_date_gives_none():
    current = _df((91, 27.558, "غير محدد"))
    hist = _df((91, 27.412, "15/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {91: None}


def test_day_first_dates_are_parsed_correctly():
    """التواريخ يوم/شهر/سنة: 03/12/2026 = 3 ديسمبر مش 12 مارس."""
    current = _df((91, 27.558, "03/12/2026"))
    hist = _df((91, 27.412, "29/11/2026"))
    assert tenor_trend.change_vs_previous(current, hist) == {91: 0.146}


def test_tiny_rounding_difference_counts_as_unchanged():
    current = _df((91, 27.558, "22/11/2026"))
    hist = _df((91, 27.5584, "15/11/2026"))
    delta = tenor_trend.change_vs_previous(current, hist)[91]
    text, css_class = tenor_trend.change_badge(delta)
    assert text == tenor_trend.FLAT_TEXT
    assert css_class == tenor_trend.CHANGE_FLAT_CLASS


@pytest.mark.parametrize(
    "delta,arrow,css_class,colour",
    [
        (0.146, "▲", "tenor-card-change--up", "#22c55e"),
        (-0.146, "▼", "tenor-card-change--down", "#ef4444"),
    ],
)
def test_badge_text_class_and_colour(delta, arrow, css_class, colour):
    """الزيادة أخضر والنقصان أحمر، بنفس ألوان الشريط المعتمدة."""
    text, cls = tenor_trend.change_badge(delta)
    assert cls == css_class
    assert text.startswith(arrow)
    assert "عن العطاء السابق" in text
    assert "{:+.3f}%".format(delta) in text
    css = open("css/polish.css", encoding="utf-8").read()
    css_no_space = "".join(css.split())
    assert "{}{{color:{}}}".format(cls, colour) in css_no_space


def test_badge_for_flat_and_no_previous_are_gray():
    flat_text, flat_cls = tenor_trend.change_badge(0)
    none_text, none_cls = tenor_trend.change_badge(None)
    assert (flat_text, flat_cls) == (
        "= بدون تغيير",
        "tenor-card-change--flat",
    )
    assert (none_text, none_cls) == (
        "— لا يوجد عطاء سابق",
        "tenor-card-change--none",
    )


def test_number_is_isolated_for_rtl():
    """الرقم بيتعزل LTR عشان الإشارة والنسبة ما يتقلبوش في سياق عربي."""
    up, _ = tenor_trend.change_badge(0.146)
    down, _ = tenor_trend.change_badge(-0.146)
    assert "\u2066+0.146%\u2069" in up
    assert "\u2066-0.146%\u2069" in down


def test_change_line_html_contains_base_and_colour_classes():
    html = tenor_trend.change_line_html(0.146)
    assert html.startswith("<div class='tenor-card-change tenor-card-change--up'>")
    assert html.endswith("</div>")
    assert "▲" in html
    assert "tenor-card-change--none" in tenor_trend.change_line_html(None)
