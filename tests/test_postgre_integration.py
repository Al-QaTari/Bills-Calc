# tests/test_postgre_integration.py

import pytest
import streamlit as st
from sqlalchemy import text

import constants as C
from cbe_scraper import CbeScraper
from postgres_manager import PostgresDBManager
from tests.pg_local import local_pg_uri

from .test_cbe_scraper import MOCK_HTML_CONTENT, assert_expected_rows

# ✅ الاختبار بيمسح الجدول كله، فبيتخطى إلا لو POSTGRES_URI محلي.
# الفحص على الرابط نفسه مش على وجود المتغير: postgres_manager بينادي load_dotenv()
# وقت الاستيراد فوق، فأي .env فيه رابط Neon كان بيعدّي بوابة «المتغير موجود»
# والاختبار يمسح تاريخ العوائد الحقيقي (مراجعة 2026-12-09).
LOCAL_PG_URI = local_pg_uri()
pytestmark = pytest.mark.skipif(
    not LOCAL_PG_URI,
    reason=(
        "needs a LOCAL PostgreSQL (POSTGRES_URI on localhost/127.0.0.1): this test "
        "deletes every row, so it refuses to run against any other database"
    ),
)


@pytest.fixture
def postgres_db():
    """
    🔧 قاعدة بيانات PostgreSQL نظيفة للاختبار
    """
    if not local_pg_uri():
        pytest.fail(
            "❌ POSTGRES_URI مش محلي: الاختبار بيمسح كل الصفوف، فمش بيشتغل غير على قاعدة محلية."
        )
    st.cache_data.clear()
    st.cache_resource.clear()
    db = PostgresDBManager()

    # 🧹 مسح الجدول بالكامل قبل كل اختبار
    with db.engine.begin() as conn:
        conn.execute(text(f'DELETE FROM "{C.TABLE_NAME}"'))

    return db


@pytest.mark.integration
def test_postgre_full_integration_parse_save_load(postgres_db):
    """
    🧪 اختبار PostgreSQL: تحليل → حفظ → تحميل → تحقق
    """
    scraper = CbeScraper()
    parsed_df = scraper._parse_cbe_html(MOCK_HTML_CONTENT)

    assert len(parsed_df) == 4

    postgres_db.save_data(parsed_df)

    latest_data, _ = postgres_db.load_latest_data()

    assert latest_data is not None
    assert len(latest_data) == 4

    df_91 = latest_data[latest_data["tenor"] == 91]
    assert not df_91.empty
    assert df_91["yield"].iloc[0] == 27.558
    assert_expected_rows(latest_data, check_dates=False, nominal_tenors=True)


@pytest.mark.integration
def test_postgre_load_latest_returns_latest_session_per_tenor(postgres_db):
    """نفس سلوك SQLite على PostgreSQL الحقيقي: كل أجل بأحدث جلسة ليه، و357 يتعرض 364."""
    import pandas as pd

    def rows(date_str, pairs):
        d = pd.to_datetime(date_str, dayfirst=True)
        return pd.DataFrame(
            {
                C.DATE_COLUMN_NAME: [d] * len(pairs),
                C.TENOR_COLUMN_NAME: [t for t, _ in pairs],
                C.YIELD_COLUMN_NAME: [y for _, y in pairs],
                C.SESSION_DATE_COLUMN_NAME: [date_str] * len(pairs),
            }
        )

    for i in range(30):
        postgres_db.save_data(rows(f"{i + 1:02d}/01/2026", [(91, 20.0 + i / 100)]))
    postgres_db.save_data(rows("19/11/2026", [(182, 27.192), (357, 25.043)]))
    postgres_db.save_data(rows("22/11/2026", [(91, 27.558), (273, 26.758)]))

    latest, _ = postgres_db.load_latest_data()
    got = {
        int(r[C.TENOR_COLUMN_NAME]): (
            r[C.YIELD_COLUMN_NAME],
            r[C.SESSION_DATE_COLUMN_NAME],
        )
        for _, r in latest.iterrows()
    }
    assert got == {
        91: (27.558, "22/11/2026"),
        182: (27.192, "19/11/2026"),
        273: (26.758, "22/11/2026"),
        364: (25.043, "19/11/2026"),
    }
