"""الرابط اللي بيتقدم لـ create_engine: السائق صريح دايمًا.

من SQLAlchemy 2.1 بقى postgresql:// معناه سائق psycopg (v3)، والتطبيق بيشحن
psycopg2 بس. أي محرك من رابط من غير سائق بيفشل بـ ModuleNotFoundError،
فالاختبارات دي بتقفل كل مسار بيعمل محرك من رابط اتصال.
"""

import os
import sys

import pytest
from sqlalchemy import create_engine, text

import backfill_history
import db_access
import postgres_manager
from tests.pg_local import is_local_uri

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import db_maintenance  # noqa: E402


@pytest.mark.parametrize(
    "given, expected",
    [
        ("postgres://u:p@h:5432/db", "postgresql+psycopg2://u:p@h:5432/db"),
        (
            "postgresql://u:p@h/db?sslmode=require",
            "postgresql+psycopg2://u:p@h/db?sslmode=require",
        ),
        ("postgresql+psycopg2://u:p@h/db", "postgresql+psycopg2://u:p@h/db"),
        ("postgresql+psycopg://u:p@h/db", "postgresql+psycopg://u:p@h/db"),
        (
            "sqlite:///data/cbe_historical_data.db",
            "sqlite:///data/cbe_historical_data.db",
        ),
        ("", ""),
    ],
)
def test_the_driver_is_named_explicitly(given, expected):
    assert db_access.psycopg2_url(given) == expected


@pytest.mark.parametrize(
    "uri",
    [
        "postgres://u:p@127.0.0.1:5432/db",
        "postgresql://u:p@127.0.0.1:5432/db",
        "postgresql+psycopg2://u:p@127.0.0.1:5432/db",
    ],
)
def test_backfill_make_engine_names_the_driver(monkeypatch, uri):
    monkeypatch.setenv("POSTGRES_URI", uri)
    engine, kind = backfill_history.make_engine("postgres")
    try:
        assert kind == "postgres"
        assert engine.url.drivername == "postgresql+psycopg2"
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    "uri",
    [
        "postgres://u:p@h/db",
        "postgresql://u:p@h/db",
        "postgresql+psycopg2://u:p@h/db",
    ],
)
def test_maintenance_engine_names_the_driver(uri):
    engine = db_maintenance.make_engine(uri)
    try:
        assert engine.url.drivername == "postgresql+psycopg2"
    finally:
        engine.dispose()


def test_the_app_manager_normalises_the_uri_before_building_the_engine(monkeypatch):
    """PostgresDBManager هو محرك التطبيق الأساسي: الرابط لازم يوصله بسائق صريح."""
    sentinel = object()
    seen = []

    def fake_shared_engine(uri):
        seen.append(uri)
        return sentinel

    monkeypatch.setattr(postgres_manager, "_get_shared_engine", fake_shared_engine)
    monkeypatch.setattr(
        postgres_manager.PostgresDBManager, "_init_db", lambda self: None
    )
    monkeypatch.setenv("POSTGRES_URI", "postgresql://u:p@h/db")
    manager = postgres_manager.PostgresDBManager()
    assert seen == ["postgresql+psycopg2://u:p@h/db"]
    assert manager.engine is sentinel


def test_a_bare_url_connects_through_the_new_path():
    """فحص مباشر: create_engine من postgresql:// عادي، وبعدين اتصال حقيقي."""
    uri = (os.environ.get("POSTGRES_URI") or "").strip()
    if not is_local_uri(uri):
        pytest.skip("needs a LOCAL PostgreSQL test database")
    engine = create_engine(db_access.psycopg2_url(uri))
    try:
        assert engine.url.drivername == "postgresql+psycopg2"
        with engine.connect() as conn:
            assert conn.execute(text("select 1")).scalar() == 1
    finally:
        engine.dispose()
