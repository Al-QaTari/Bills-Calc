import warnings
from datetime import date

import numpy as np
import pandas as pd

import market_compare as mc


def _df():
    return pd.DataFrame(
        {
            "tenor": [91, 91, 182, 364, 357],
            "yield": [27.0, 27.5, 28.0, 26.0, 26.4],
            "session_date": [
                "01/11/2026",
                "15/11/2026",
                "15/11/2026",
                "10/10/2026",
                "20/11/2026",
            ],
        }
    )


def test_prepare_parses_dayfirst_and_sorts():
    s = mc.prepare_sessions(_df())
    assert s["session"].is_monotonic_increasing
    assert s["session"].iloc[0] == pd.Timestamp(2026, 10, 10)


def test_prepare_bad_input_is_empty():
    assert mc.prepare_sessions(None).empty
    assert mc.prepare_sessions(pd.DataFrame({"a": [1]})).empty


def test_latest_on_or_before_issue_and_better():
    s = mc.prepare_sessions(_df())
    c = mc.compare_bill(s, 91, 28.0, date(2026, 11, 16))
    assert c["status"] == "better" and c["market_yield"] == 27.5
    assert c["diff"] == 0.5 and c["session"] == date(2026, 11, 15)


def test_same_day_session_counts_and_future_session_does_not():
    s = mc.prepare_sessions(_df())
    assert mc.compare_bill(s, 91, 27.5, date(2026, 11, 15))["status"] == "same"
    c = mc.compare_bill(s, 91, 27.0, date(2026, 11, 10))
    assert c["market_yield"] == 27.0  # عطاء 1/11 مش 15/11


def test_weaker():
    s = mc.prepare_sessions(_df())
    assert mc.compare_bill(s, 91, 27.0, date(2026, 11, 16))["status"] == "weaker"


def test_gap_over_21_days_is_none():
    s = mc.prepare_sessions(_df())
    assert mc.compare_bill(s, 182, 28.0, date(2026, 12, 7))["status"] == "none"
    assert mc.compare_bill(s, 182, 28.0, date(2026, 12, 6))["status"] != "none"
    assert mc.bill_line({"status": "none"}) == "لا يوجد عطاء مقارن"


def test_no_prior_auction_or_tenor_is_none():
    s = mc.prepare_sessions(_df())
    assert mc.compare_bill(s, 91, 27.0, date(2026, 10, 1))["status"] == "none"
    assert mc.compare_bill(s, 273, 27.0, date(2026, 11, 16))["status"] == "none"
    assert (
        mc.compare_bill(mc.prepare_sessions(None), 91, 1, date.today())["status"]
        == "none"
    )


def test_odd_tenor_matches_nominal():
    s = mc.prepare_sessions(_df())
    s["tenor"] = s["tenor"].map(lambda t: 364 if t == 357 else t)
    c = mc.compare_bill(s, 357, 27.0, date(2026, 11, 21))
    assert c["status"] == "better" and c["market_yield"] == 26.4


def test_lines_are_labelled_estimate():
    s = mc.prepare_sessions(_df())
    assert "تقدير" in mc.bill_line(mc.compare_bill(s, 91, 28.0, date(2026, 11, 16)))


def test_takeaways():
    s = mc.prepare_sessions(_df())
    latest = mc.latest_by_tenor(s)
    assert set(latest["tenor"]) == {91, 182, 364, 357}
    assert "العائد الأعلى حاليًا في أجل 182 يوم" in mc.curve_takeaway(latest)
    assert "26.29" not in mc.curve_takeaway(latest)
    st_ = mc.period_stats(s[s["tenor"] == 91])
    assert st_.iloc[0]["avg"] == 27.25 and st_.iloc[0]["n"] == 2
    assert "91" in mc.range_takeaway(st_)
    assert mc.curve_takeaway(None) and mc.range_takeaway(None)


def test_csv_export_neutralizes_formula_notes():
    import ledger

    row = {c: None for c in ledger._LEDGER_COLS}
    row["id"] = 1
    row["note"] = "=HYPERLINK(1)"
    out = ledger.rows_to_csv([row])
    assert "'=HYPERLINK(1)" in out


def _stats(last, avg):
    return pd.DataFrame(
        {
            "tenor": [91, 182, 273, 364],
            "avg": avg,
            "min": [a - 0.5 for a in avg],
            "max": [a + 0.5 for a in avg],
            "last": last,
            "n": [10, 10, 10, 10],
        }
    )


def test_range_takeaway_uses_high_low_and_latest_only():
    st_ = _stats(
        last=[25.25, 25.74, 26.30, 26.35],
        avg=[24.51, 25.34, 25.86, 25.78],
    )
    msg = mc.range_takeaway(st_)
    assert "متوسط" not in msg
    assert "26.36%" in msg and "273" in msg
    assert "24.01%" in msg and "91" in msg
    assert "25.25%" in msg and "26.35%" in msg


def test_range_takeaway_handles_one_tenor_and_empty_input():
    one = pd.DataFrame(
        {
            "tenor": [91],
            "avg": [25.0],
            "min": [24.5],
            "max": [25.5],
            "last": [25.25],
            "n": [5],
        }
    )
    msg = mc.range_takeaway(one)
    assert "متوسط" not in msg
    assert "آخر عطاء لكل الآجال كان" in msg
    assert mc.range_takeaway(None) == "لا توجد بيانات في هذه الفترة."


def test_latest_by_tenor_does_not_emit_numpy_generic_timedelta_deprecation():
    """نافذة الأيام تتحسب من غير أي DeprecationWarning من numpy.

    السطر القديم (pd.Timedelta(days=window_days)) كان بيطلّع
    "The 'generic' unit for NumPy timedelta is deprecated" على numpy الجديد.
    """
    s = mc.prepare_sessions(_df())
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        normal = mc.latest_by_tenor(s, window_days=120)
        numpy_typed = mc.latest_by_tenor(s, window_days=np.int64(120))

    deprecations = [
        f"{w.category.__name__}: {w.message}"
        for w in caught
        if issubclass(w.category, DeprecationWarning)
    ]
    assert deprecations == [], deprecations

    # نفس النتيجة بالظبط في الحالتين: آخر عطاء لكل أجل داخل النافذة
    assert sorted(normal["tenor"]) == [91, 182, 357, 364]
    assert normal.equals(numpy_typed)


def test_prepare_uses_strict_day_first_format_and_nat_for_others():
    """التاريخ بيتقري %d/%m/%Y بالتنسيق الصريح: مفيش قلب يوم/شهر، وأي تنسيق تاني بيبقى NaT."""
    df = pd.DataFrame(
        {
            "tenor": [91, 91, 91, 91],
            "yield": [27.0, 27.1, 27.2, 27.3],
            "session_date": ["07/12/2026", "7/12/2026", "2026-12-07", "07-12-2026"],
        }
    )
    s = mc.prepare_sessions(df)
    # الصفين اللي بتنسيقنا بس (بيوم مبطّن أو مش مبطّن)، والاتنين 7 ديسمبر مش 12 يوليو
    assert len(s) == 2
    assert set(s["session"]) == {pd.Timestamp(2026, 12, 7)}
    assert s["session"].iloc[0].day == 7 and s["session"].iloc[0].month == 12
