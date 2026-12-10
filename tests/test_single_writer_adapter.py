"""قاعدة الكاتب الواحد لملف data/cbe_historical_data.db.

لما POSTGRES_URI يكون مضبوطًا، update_data.py بيكتب في PostgreSQL بس، وملف
SQLite اللي في المستودع بيتكتب من وظيفة sqlite-sync وحدها. من غير POSTGRES_URI
(تشغيل محلي بلا قاعدة) الملف هو المخزن الوحيد، زي ما كان بالظبط.
"""

from __future__ import annotations

import sqlite3

import pytest

import db_manager
import update_data as ud


def _store_class(label, error=None):
    """بديل للمدير: بيعدّ مرات الإنشاء، وبيرمي لو الطلب عليه ممنوع."""

    class _Store:
        calls = 0
        name = label

        def __init__(self, *args, **kwargs):
            type(self).calls += 1
            if error is not None:
                raise error

    return _Store


@pytest.fixture(autouse=True)
def _isolated(monkeypatch):
    """مفيش Sentry، وقاموس المديرين مبيتلمسش في الموديول الحقيقي."""
    monkeypatch.delenv("SENTRY_DSN", raising=False)
    monkeypatch.setattr(ud, "DB_MANAGERS", {"primary": None, "fallback": None})


def test_with_postgres_there_is_one_store_and_the_file_is_never_opened(monkeypatch):
    """POSTGRES_URI مضبوط: مدير واحد بس، ومفيش إنشاء لمدير SQLite خالص."""
    monkeypatch.setenv("POSTGRES_URI", "postgresql://u:p@localhost:5432/x")
    pg = _store_class("postgres")
    lite = _store_class("sqlite")
    monkeypatch.setattr(ud, "PostgresDBManager", pg)
    monkeypatch.setattr(ud, "SQLiteDBManager", lite)

    adapters = ud._initialize_services()

    assert [a.name for a in adapters] == ["postgres"]
    assert pg.calls == 1
    assert lite.calls == 0


def test_a_broken_postgres_does_not_fall_back_to_the_file(monkeypatch):
    """Postgres واقع وPOSTGRES_URI موجود: التشغيلة تفشل بصوت عالي، مش تكتب محليًا.

    قبل كده كانت بتحفظ في الملف المحلي وتطبع نجاح والتشغيلة تفضل خضرا،
    وPostgres ماخدش حاجة.
    """
    monkeypatch.setenv("POSTGRES_URI", "postgresql://u:p@localhost:5432/x")
    pg = _store_class("postgres", error=RuntimeError("down"))
    lite = _store_class("sqlite")
    monkeypatch.setattr(ud, "PostgresDBManager", pg)
    monkeypatch.setattr(ud, "SQLiteDBManager", lite)

    with pytest.raises(
        RuntimeError, match="لا يمكن العثور على مدير قاعدة بيانات مناسب"
    ):
        ud._initialize_services()
    assert pg.calls == 1
    assert lite.calls == 0


def test_without_postgres_the_local_file_is_still_the_store(monkeypatch):
    """تشغيل محلي بلا POSTGRES_URI: الملف المحلي هو المخزن، زي ما كان."""
    monkeypatch.delenv("POSTGRES_URI", raising=False)
    pg = _store_class("postgres")
    lite = _store_class("sqlite")
    monkeypatch.setattr(ud, "PostgresDBManager", pg)
    monkeypatch.setattr(ud, "SQLiteDBManager", lite)

    adapters = ud._initialize_services()

    assert [a.name for a in adapters] == ["sqlite"]
    assert pg.calls == 0


def test_the_local_path_creates_a_working_sqlite_file(monkeypatch, tmp_path):
    """المسار المحلي الحقيقي (مش بديل): بينشئ الملف والجدول ويفتحه للقراءة."""
    monkeypatch.delenv("POSTGRES_URI", raising=False)
    monkeypatch.setattr(db_manager, "DATA_DIR", tmp_path)
    assert ud.SQLiteDBManager is db_manager.SQLiteDBManager

    adapters = ud._initialize_services()

    assert len(adapters) == 1
    assert isinstance(adapters[0], db_manager.SQLiteDBManager)
    db_file = tmp_path / "cbe_historical_data.db"
    assert db_file.exists()
    assert adapters[0].get_latest_session_date() is None
    con = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True)
    try:
        tables = {
            row[0]
            for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
    finally:
        con.close()
    assert "cbe_t_bills" in tables
