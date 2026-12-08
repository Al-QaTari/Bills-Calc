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
    assert colours[-1] == "#f472b6"  # 364 وردي فاتح مش ذهبي، عشان ما يتلخبطش مع 91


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


def _counting_store(monkeypatch, hv, rows, strip_rows=None, authed=False):
    """مخزن بيعدّ القراءات: مين اتقرا وكام مرة."""
    import ledger_auth

    calls = {"list_all": 0, "list_strip_rows": 0}

    class _Store:
        def list_all(self):
            calls["list_all"] += 1
            return rows

        def list_strip_rows(self, include_amounts=False):
            calls["list_strip_rows"] += 1
            assert include_amounts is False  # زائر: مفيش مبالغ
            return rows if strip_rows is None else strip_rows

    monkeypatch.setattr(hv.ledger, "LedgerStore", lambda: _Store())
    monkeypatch.setattr(ledger_auth, "is_authenticated", lambda: authed)
    return calls


def test_anonymous_page_never_reads_the_whole_ledger(monkeypatch):
    """زائر مش داخل: قراءة ضيقة مرة واحدة، ومفيش list_all خالص."""
    import ui.historical_data_view as hv

    calls = _counting_store(monkeypatch, hv, rows=[{"id": 1}, {"id": 2}])
    bills, has_open = hv._ledger_open_bills()
    assert bills is None
    assert has_open is True
    assert calls == {"list_all": 0, "list_strip_rows": 1}


def test_anonymous_page_says_nothing_when_nothing_is_open(monkeypatch):
    import ui.historical_data_view as hv

    calls = _counting_store(monkeypatch, hv, rows=[{"id": 1, "sold_on": "01/12/2026"}])
    assert hv._ledger_open_bills() == (None, False)  # مباعش
    assert calls["list_all"] == 0
    assert hv._ledger_has_open_bills() is False


def test_signed_in_render_reads_the_ledger_once(monkeypatch):
    """داخل بكلمة المرور: قراءة واحدة بس للرسمة، مش اتنين."""
    import ui.historical_data_view as hv

    rows = [{"id": 1}, {"id": 2, "sold_on": "01/12/2026"}]
    calls = _counting_store(monkeypatch, hv, rows=rows, authed=True)
    bills, has_open = hv._ledger_open_bills()
    assert [r["id"] for r in bills] == [1]
    assert has_open is True
    assert calls == {"list_all": 1, "list_strip_rows": 0}


def test_ledger_read_failure_stays_quiet(monkeypatch):
    import ui.historical_data_view as hv

    def _boom():
        raise RuntimeError("db down")

    monkeypatch.setattr(hv.ledger, "LedgerStore", _boom)
    assert hv._ledger_open_bills() == (None, False)  # القاعدة مش متاحة: منعرضش الجملة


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
        182: "#22d3ee",
        273: "#a78bfa",
        364: "#f472b6",
    }
    assert tenor_color(357) == "#f472b6"  # أجل قريب من 364 بياخد لونه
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


# ---------------- F7: نص جاي من القاعدة بيتعمله escape عند الحقن ----------------
def test_session_date_from_the_database_is_escaped_in_the_header_html():
    from ui.home_page import _auction_header_html

    html = _auction_header_html(
        "عطاء الخميس", "<b>x</b>\" onload='alert(1)", "<span></span>"
    )
    assert "<b>x</b>" not in html
    assert "&lt;b&gt;x&lt;/b&gt;" in html
    assert "onload='alert(1)" not in html  # علامة التنصيص اتشفرت
    assert "&#x27;" in html or "&quot;" in html
    assert "<span></span>" in html  # البادجات جاية من الكود ومش بتتشفر


def test_stats_table_escapes_cells():
    import pandas as pd

    from ui.historical_data_view import _stats_table_html

    table = pd.DataFrame(
        {"<i>عمود</i>": ["<script>alert(1)</script>"], "آخر عائد": [25.5]}
    )
    html = _stats_table_html(table)
    assert "<script>" not in html and "&lt;script&gt;" in html
    assert "<i>عمود</i>" not in html
    assert "25.50%" in html  # الأرقام زي ما هي
