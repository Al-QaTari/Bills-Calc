from streamlit.testing.v1 import AppTest

_OK = """
import pandas as pd
from state_manager import StateManager
from ui.historical_data_view import render_historical_data_view

StateManager.set(
    "historical_df",
    pd.DataFrame(
        {
            "tenor": [91, 91, 182, 273, 364],
            "yield": [27.0, 27.5, 28.0, 26.0, 25.0],
            "session_date": ["01/11/2026", "15/11/2026", "01/11/2026", "15/11/2026", "15/11/2026"],
            "scrape_date": pd.to_datetime(
                ["2026-11-01", "2026-11-15", "2026-11-01", "2026-11-15", "2026-11-15"]
            ),
        }
    ),
)
render_historical_data_view()
"""

_EMPTY = """
import pandas as pd
from state_manager import StateManager
from ui.historical_data_view import render_historical_data_view

StateManager.set("historical_df", pd.DataFrame())
render_historical_data_view()
"""


def test_history_renders_with_open_market_expander():
    """«افهم السوق ببساطة» بتفضل مفتوحة، و«خيارات العرض والتصفية» مقفولة."""
    at = AppTest.from_string(_OK).run(timeout=30)
    assert not at.exception
    mk = [e for e in at.expander if "افهم السوق" in e.label]
    assert len(mk) == 1
    assert mk[0].proto.expanded is True
    filters = [e for e in at.expander if "خيارات العرض والتصفية" in e.label]
    assert len(filters) == 1
    assert filters[0].proto.expanded is False


def test_history_empty_shows_error_not_crash():
    at = AppTest.from_string(_EMPTY).run(timeout=30)
    assert not at.exception
    assert len(at.error) == 1


def _latest():
    import pandas as pd

    return pd.DataFrame(
        {
            "tenor": [91, 182, 273, 364],
            "yield": [25.25, 25.74, 26.30, 26.35],
            "session": pd.to_datetime(["2026-11-29"] * 4),
        }
    )


def test_bar_chart_starts_above_zero_so_the_difference_is_visible():
    import ui.historical_data_view as hv

    fig = hv._latest_bar_figure(_latest(), None)
    low, high = fig.layout.yaxis.range
    assert low > 0  # المحور مش من الصفر
    assert low < 25.25 and high > 26.35  # وبيغطي كل القيم
    assert fig.layout.yaxis.title.text in (None, "")  # مفيش عنوان رأسي متدور
    assert fig.layout.title.text in (None, "")  # العنوان فوق الرسم مرة واحدة بس
    assert fig.layout.xaxis.title.text in (None, "")


def test_bar_chart_gives_each_tenor_its_own_colour():
    import ui.historical_data_view as hv

    fig = hv._latest_bar_figure(_latest(), None)
    colours = list(fig.data[0].marker.color)
    from tenors import TENOR_COLORS

    assert colours == [TENOR_COLORS[t] for t in (91, 182, 273, 364)]
    assert colours[-1] == "#cbd5e1"  # 364 رمادي فاتح مش ذهبي، عشان ما يتلخبطش مع 91


def test_bar_chart_keeps_bill_markers_inside_the_axis():
    import ui.historical_data_view as hv

    bills = [{"id": 1, "no": 1, "tenor_days": 91, "yield_rate": 27.5}]
    fig = hv._latest_bar_figure(_latest(), bills)
    assert len(fig.data) == 2
    assert fig.layout.yaxis.range[1] > 27.5


def test_stats_grid_html_keeps_every_value_and_the_last_column():
    import pandas as pd

    import ui.historical_data_view as hv

    table = pd.DataFrame(
        {
            "الأجل": ["91 يومًا"],
            "الأقل": [23.83],
            "الأعلى": [25.25],
            "آخر عائد": [25.25],
        }
    )
    html = hv._stats_table_html(table)
    assert html.count("scope='col'") == 4  # الأجل + الأقل + الأعلى + آخر عائد
    assert "23.83%" in html and "25.25%" in html
    assert "<th scope='col'>آخر عائد</th>" in html  # العنوان من غير %، والخلية فيها %
    assert "stats-last" in html  # عمود «آخر عائد» مميز بلونه
    assert "المتوسط" not in html  # عمود المتوسط اتشال
    assert "dir='rtl'" in html


def test_ledger_caption_only_when_the_ledger_has_open_bills(monkeypatch):
    import ui.historical_data_view as hv

    class _Store:
        def __init__(self, rows):
            self._rows = rows

        def list_all(self):
            return self._rows

    monkeypatch.setattr(hv.ledger, "LedgerStore", lambda: _Store([]))
    assert hv._ledger_has_open_bills() is False
    monkeypatch.setattr(
        hv.ledger,
        "LedgerStore",
        lambda: _Store([{"id": 1, "sold_on": "01/12/2026"}]),
    )
    assert hv._ledger_has_open_bills() is False  # مباعش
    monkeypatch.setattr(hv.ledger, "LedgerStore", lambda: _Store([{"id": 2}]))
    assert hv._ledger_has_open_bills() is True  # لسه مفتوح

    def _boom():
        raise RuntimeError("db down")

    monkeypatch.setattr(hv.ledger, "LedgerStore", _boom)
    assert hv._ledger_has_open_bills() is False  # القاعدة مش متاحة: منعرضش الجملة


def test_market_section_renders_the_stats_grid_as_html():
    from streamlit.testing.v1 import AppTest

    src = """
import pandas as pd
from ui.historical_data_view import render_market_insights

df = pd.DataFrame(
    {
        "tenor": [91, 91, 182, 273, 364],
        "yield": [25.0, 25.25, 25.74, 26.30, 26.35],
        "session_date": ["01/11/2026", "29/11/2026", "29/11/2026", "29/11/2026", "29/11/2026"],
        "scrape_date": pd.to_datetime(["2026-11-01", "2026-11-29", "2026-11-29", "2026-11-29", "2026-11-29"]),
    }
)
render_market_insights(df, df)
"""
    at = AppTest.from_string(src).run(timeout=30)
    assert not at.exception
    body = "".join(m.value for m in at.markdown)
    assert "stats-grid" in body and "آخر عائد" in body and "25.25%" in body
    assert "المتوسط" not in body
    assert not any("إذا دخلت إلى" in c.value for c in at.caption)


def test_tenor_palette_is_one_constant_without_red_or_green():
    from tenors import DEFAULT_TENOR_COLOR, TENOR_COLORS, tenor_color

    assert TENOR_COLORS == {
        91: "#fbbf24",
        182: "#60a5fa",
        273: "#a78bfa",
        364: "#cbd5e1",
    }
    assert tenor_color(357) == "#cbd5e1"  # أجل قريب من 364 بياخد لونه
    assert tenor_color(500) == DEFAULT_TENOR_COLOR


def test_every_chart_hides_the_plotly_mode_bar():
    import os
    import re

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    src = open(
        os.path.join(root, "ui", "historical_data_view.py"), encoding="utf-8"
    ).read()
    calls = re.findall(r"st\.plotly_chart\(", src)
    assert calls
    assert src.count('"displayModeBar": False') >= len(calls)


def test_line_chart_uses_the_shared_palette():
    import ui.historical_data_view as hv

    assert hv.tenor_color is __import__("tenors").tenor_color
    assert not hasattr(hv, "TENOR_BAR_COLORS")
