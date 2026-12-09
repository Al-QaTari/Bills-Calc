# tests/test_cbe_scraper.py
import pandas as pd
import pytest

import constants as C
from cbe_scraper import CbeScraper

# =====================
# 🔧 إعداد HTML وهمي ثابت
# =====================
MOCK_HTML_CONTENT = """
<html><body>
    <h2>النتائج</h2><table><thead><tr><th>البيان</th><th>182</th><th>357</th></tr></thead>
    <tbody><tr><td>تاريخ الجلسة</td><td>10/07/2025</td><td>10/07/2025</td></tr></tbody></table>
    <p><strong>تفاصيل العروض المقبولة</strong></p>
    <table><tbody><tr><td>متوسط العائد المرجح</td><td>27.192</td><td>25.043</td></tr></tbody></table>

    <h2>النتائج</h2><table><thead><tr><th>البيان</th><th>91</th><th>273</th></tr></thead>
    <tbody><tr><td>تاريخ الجلسة</td><td>11/07/2025</td><td>11/07/2025</td></tr></tbody></table>
    <p><strong>تفاصيل العروض المقبولة</strong></p>
    <table><tbody><tr><td>متوسط العائد المرجح</td><td>27.558</td><td>26.758</td></tr></tbody></table>
</body></html>
"""


# القيم المتوقعة من الـ HTML أعلاه: الأجل -> (العائد، تاريخ الجلسة)
EXPECTED_ROWS = {
    91: (27.558, "11/07/2025"),
    182: (27.192, "10/07/2025"),
    273: (26.758, "11/07/2025"),
    357: (25.043, "10/07/2025"),
}


def assert_expected_rows(df, check_dates=True, nominal_tenors=False):
    """
    يتأكد إن كل أجل ليه صف واحد بالعائد (وتاريخ الجلسة) الصح.
    nominal_tenors=True: القاعدة بتعرض أذن السنة 357 على إنه 364 (الأجل الأساسي).
    """
    shown = {357: 364} if nominal_tenors else {}
    expected = {shown.get(k, k): v for k, v in EXPECTED_ROWS.items()}
    tenors = [int(t) for t in df[C.TENOR_COLUMN_NAME]]
    assert sorted(tenors) == sorted(expected), "كل أجل لازم يظهر مرة واحدة"
    for _, row in df.iterrows():
        exp_yield, exp_date = expected[int(row[C.TENOR_COLUMN_NAME])]
        assert row[C.YIELD_COLUMN_NAME] == pytest.approx(exp_yield)
        if check_dates:
            assert row["session_date"] == exp_date


# =====================
# 🧪 Fixtures
# =====================
@pytest.fixture
def scraper() -> CbeScraper:
    """🔧 يُعيد كائن CbeScraper مهيأ للاختبار."""
    return CbeScraper()


# =====================
# 🧪 Tests
# =====================


def test_html_parser_extracts_correct_data(scraper: CbeScraper):
    """🧪 يتأكد من استخراج البيانات وتحويلها إلى DataFrame صالح."""
    df = scraper._parse_cbe_html(MOCK_HTML_CONTENT)

    assert isinstance(df, pd.DataFrame)
    assert not df.empty
    assert "session_date_dt" in df.columns
    assert C.TENOR_COLUMN_NAME in df.columns
    assert C.YIELD_COLUMN_NAME in df.columns
    assert C.DATE_COLUMN_NAME in df.columns

    assert len(df) == 4  # 4 صفوف (2 تواريخ × 2 عوائد لكل جلسة)

    # التحقق من التاريخ الأحدث
    latest_session = df["session_date_dt"].max().strftime("%d/%m/%Y")
    assert latest_session == "11/07/2025"

    # كل أجل بعائده وتاريخ جلسته الصح (مش بس واحد منهم)
    assert_expected_rows(df)

    # التحقق من قيمة العائد 357
    yield_357 = df[df[C.TENOR_COLUMN_NAME] == 357][C.YIELD_COLUMN_NAME].iloc[0]
    assert yield_357 == pytest.approx(25.043)


def test_structure_verification_passes(scraper: CbeScraper):
    """🧪 يتأكد من أن HTML صالح يتم قبوله عند التحقق."""
    scraper._verify_page_structure(MOCK_HTML_CONTENT)


def test_structure_verification_fails_on_missing_keyword(scraper: CbeScraper):
    """🧪 يتأكد من أن التحقق من البنية يفشل إذا غابت علامة أساسية."""
    bad_html = MOCK_HTML_CONTENT.replace("متوسط العائد المرجح", "عنصر مفقود")

    with pytest.raises(RuntimeError) as exc_info:
        scraper._verify_page_structure(bad_html)

    assert "متوسط العائد المرجح" in str(exc_info.value)


# ---------------- F2: صفحة لسه نازلة مقابل صفحة اتغير شكلها ----------------
def _fixture(name: str) -> str:
    import os

    path = os.path.join(os.path.dirname(__file__), "fixtures", name)
    with open(path, encoding="utf-8") as f:
        return f.read()


def test_a_page_with_no_results_yet_is_not_published():
    """الجدول بأعمدة صح ومن غير صفوف = لسه مفيش نتائج: حالة عادية، مش عطل."""
    import cbe_scraper as cs

    state, reason = cs.classify_results_page(_fixture("cbe_not_published.html"))
    assert state == cs.SCRAPE_NOT_PUBLISHED
    assert reason  # سبب مقروء


def test_a_changed_layout_is_flagged_with_what_was_expected_and_found():
    import cbe_scraper as cs

    state, reason = cs.classify_results_page(_fixture("cbe_layout_changed.html"))
    assert state == cs.SCRAPE_LAYOUT_CHANGED
    assert "الأجل القصير" in reason  # اللي اتلاقى فعلًا، مش تخمين
    assert "91" in reason  # واللي كان متوقع


def test_the_two_fixtures_are_genuinely_different_pages():
    """الاختباران مش نسختين من نفس الصفحة: ده اللي بيخلي التمييز له معنى."""
    loading = _fixture("cbe_not_published.html")
    broken = _fixture("cbe_layout_changed.html")
    assert loading != broken
    assert "<td>" not in loading  # مفيش صفوف بيانات
    assert "<td>" in broken  # فيه صفوف بيانات ورؤوس مش أرقام


def test_a_missing_results_heading_is_a_layout_change():
    import cbe_scraper as cs

    page = "<html><body><p>متوسط العائد المرجح</p></body></html>"
    state, _ = cs.classify_results_page(page)
    assert state == cs.SCRAPE_LAYOUT_CHANGED


def test_a_skipped_section_is_logged_not_silent(caplog):
    """قسم بيتخطى لازم يتسجل: «الأجل مش في العطاء» حاجة و«القسم مش مفهوم» حاجة تانية."""
    import logging

    import cbe_scraper as cs

    scraper = cs.CbeScraper.__new__(cs.CbeScraper)
    page = (
        "<html><body><h2>النتائج</h2>"
        "<table><thead><tr><th>البيان</th><th>91</th></tr></thead>"
        "<tbody><tr><td>تاريخ الجلسة</td><td>20/11/2026</td></tr></tbody></table>"
        "</body></html>"
    )
    with caplog.at_level(logging.WARNING):
        scraper._parse_cbe_html(page)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "مش هيتحلل" in text  # القسم اللي اتخطى اتسمّى في اللوج


def test_partial_scrape_error_is_not_swallowed_by_the_scraper():
    """PartialScrapeError لازم يطلع من fetch_and_update_data_async زي ما هو.

    قبل كده الـ except العام حوالين save_data كان بيبلعه ويرجّع None، فـ update_data
    كانت تعتبره فشل حفظ عادي وتبعت update_failed زيادة على تنبيه الحارس
    (partial_scrape): تنبيهين لعطل واحد (مراجعة 2026-12-09).
    """
    import asyncio

    import cbe_scraper as cs
    from scrape_guards import PartialScrapeError

    statuses = []

    class Store:
        def load_latest_data(self):
            return None, (None, None)

        def is_duplicate_data(self, df):
            return False, ""

        def save_data(self, df):
            raise PartialScrapeError("03/12/2026", [273])

    class Source:
        last_page_state = ""
        last_page_reason = ""

        async def get_latest_yields_async(self, force_refresh=False):
            return pd.DataFrame(
                {
                    "tenor": [91, 182],
                    "yield": [27.5, 27.1],
                    "session_date": ["03/12/2026", "03/12/2026"],
                }
            )

    with pytest.raises(PartialScrapeError):
        asyncio.run(
            cs.fetch_and_update_data_async(
                data_source=Source(),
                data_store=Store(),
                status_callback=statuses.append,
            )
        )
    # ومفيش رسالة "فشل حفظ البيانات" اتقالت للمستخدم: العطل ليه تنبيهه الخاص
    assert not [s for s in statuses if "فشل حفظ" in s]
