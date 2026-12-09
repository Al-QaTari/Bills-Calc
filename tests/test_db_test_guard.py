"""بوابة قاعدة الاختبار: الاختبارات اللي بتمسح جداول مبتشتغلش غير على قاعدة محلية.

سبب وجود الملف: test_postgre_integration.py كان بيتخطى لمجرد إن POSTGRES_URI موجود،
وpostgres_manager.py بينادي load_dotenv() وقت الاستيراد، فأي .env فيه رابط Neon كان
بيعدّي البوابة والاختبار يمسح cbe_t_bills الحقيقية (مراجعة 2026-12-09).
"""

import os
import re

import pytest

from tests.pg_local import is_local_uri, local_pg_uri

ROOT = os.path.join(os.path.dirname(__file__), "..")

REMOTE = [
    "postgresql://u:p@ep-cool-name-123456.eu-central-1.aws.neon.tech/neondb",
    "postgresql://u:p@ep-cool-name-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require",
    "postgres://u:p@db.example.com:5432/bills",
    "postgresql://u:p@10.0.0.5:5432/bills",
]

LOCAL = [
    "postgresql://postgres:postgres@127.0.0.1:5432/postgres",
    "postgresql://postgres:postgres@localhost:5433/testdb",
    "postgres://u:p@[::1]:5432/db",
]


def _src(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


@pytest.mark.parametrize("uri", REMOTE)
def test_a_remote_uri_is_never_accepted(uri):
    assert is_local_uri(uri) is False
    assert local_pg_uri({"POSTGRES_URI": uri}) is None


@pytest.mark.parametrize("uri", LOCAL)
def test_a_local_uri_is_accepted(uri):
    assert local_pg_uri({"POSTGRES_URI": uri}) == uri


def test_a_uri_filled_from_dotenv_is_checked_like_any_other(monkeypatch):
    """load_dotenv() بيحط الرابط في os.environ، فالبوابة لازم تفحص الرابط نفسه.

    ده بالظبط اللي كان بيحصل: الشل فاضي، .env فيه رابط Neon، وos.environ.get
    بيرجّعه، فبوابة «المتغير موجود» كانت بتفتح على قاعدة الإنتاج.
    """
    monkeypatch.setenv("POSTGRES_URI", REMOTE[0])
    assert local_pg_uri() is None
    assert local_pg_uri(os.environ) is None


def test_missing_or_empty_uri_is_not_local(monkeypatch):
    monkeypatch.delenv("POSTGRES_URI", raising=False)
    assert local_pg_uri() is None
    assert local_pg_uri({"POSTGRES_URI": "  "}) is None


def test_the_destructive_test_modules_use_the_shared_guard():
    integ = _src("tests", "test_postgre_integration.py")
    assert "from tests.pg_local import local_pg_uri" in integ
    assert "DELETE FROM" in integ  # لسه بيمسح، بس على قاعدة محلية بس
    assert re.search(r"pytestmark = pytest\.mark\.skipif\(\s*not LOCAL_PG_URI", integ)

    saf = _src("tests", "test_storage_safeguards.py")
    assert "from tests.pg_local import local_pg_uri" in saf
    assert "LOCAL_PG = bool(local_pg_uri())" in saf
    # الاختبار اللي بيدخل فواتير في الدفتر لازم يكون محمي بنفس البوابة
    vacuum = saf.index("def test_vacuum_ledger_on_real_postgres_keeps_every_row")
    guard = saf.rindex("@pytest.mark.skipif", 0, vacuum)
    assert "not LOCAL_PG" in saf[guard:vacuum]
    # والتنظيف لازم يغطي الإدخال: try قبل أول store.add، وfinally بعده
    body = saf[vacuum : saf.index("\ndef ", vacuum + 10)]
    assert body.index("try:") < body.index("store.add(")
    assert body.index("finally:") > body.index("store.add(")
