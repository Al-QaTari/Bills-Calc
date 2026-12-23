"""بند 41: مسار واحد لإنشاء الاتصال، والفحص مش سكوت.

المشكلة اللي اتصلحت: require_rls كان بيتنادى من مكان واحد بس، وفيه مسارات تانية
بتعمل create_engine بنفسها (ledger.py:542 كان واحد منها) فالاتصال بيعدّي من غير
أي فحص. يعني الموقع يقدر يشتغل على اتصال المالك — اللي RLS مش بتطبق عليه — ومفيش
حاجة في اللوج بتقول كده.

التستات دي بتثبت تلات حاجات:
1. مفيش create_engine لـPostgreSQL بره db_access.py (فحص على الملفات نفسها).
2. connect_engine كسول وبيفحص كل جلسة PostgreSQL قبل استعلام التطبيق.
3. فشل الفحص بيتسجل بصوت عالي، وبادئة ثابتة يقدر أي فحص لوج يدور عليها.
"""

from __future__ import annotations

import ast
import logging
from pathlib import Path

import pytest
import sqlalchemy
from psycopg2.extensions import TRANSACTION_STATUS_IDLE
from sqlalchemy import event, text
from sqlalchemy.engine import make_url

import db_access

ROOT = Path(__file__).resolve().parent.parent

# ملفات مسموح لها تعمل محرك بنفسها، وبسبب مكتوب لكل واحد:
ALLOWED = {
    # مصنع الاتصال نفسه.
    "db_access.py",
    # db_manager.py بيفتح SQLite محلي لبيانات السوق (ملف على القرص)، ومفيش
    # سياسات على SQLite تتفلتر.
    "db_manager.py",
    # فاحص الدور نفسه: هو الأداة اللي بتقيس الحماية، فلو نادى require_rls كان
    # هيمنع نفسه من تشغيل الفحص على اتصال المالك - وهو بالظبط اللي بيتبعت يتفحص.
    "scripts/verify_python_role.py",
}


def _python_files():
    for path in ROOT.rglob("*.py"):
        rel = path.relative_to(ROOT)
        if rel.parts[0] in {"tests", "treasury_core"} and len(rel.parts) > 1:
            # tests may build their own engines; treasury_core is the pure
            # calculation package and has no database at all.
            continue
        if any(
            part in {".venv", "node_modules", "build", "dist"} for part in rel.parts
        ):
            continue
        yield rel, path


def test_only_the_factory_builds_a_postgres_engine():
    offenders = []
    for rel, path in _python_files():
        if str(rel) in ALLOWED:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            name = getattr(node.func, "id", None) or getattr(node.func, "attr", None)
            if name != "create_engine":
                continue
            # A sqlite URL is not the ledger database and has no policies.
            text = ast.get_source_segment(path.read_text(encoding="utf-8"), node) or ""
            if "sqlite" in text:
                continue
            offenders.append(f"{rel}:{node.lineno}")
    assert not offenders, (
        "these build a PostgreSQL engine without the shared factory, so the RLS "
        "check never runs on them: " + ", ".join(offenders)
    )


def test_construction_does_not_open_a_postgres_connection(monkeypatch):
    monkeypatch.setenv(db_access.REQUIRE_RLS_ENV, "1")

    def unexpected_connect(*args, **kwargs):
        pytest.fail("engine construction must not open a database connection")

    monkeypatch.setattr("psycopg2.connect", unexpected_connect)
    engine = db_access.connect_engine("postgresql://user@host/db", purpose="ledger")
    try:
        assert engine.url.drivername == "postgresql+psycopg2"
    finally:
        engine.dispose()


def test_a_sqlite_connection_says_why_it_was_not_checked(monkeypatch, caplog):
    monkeypatch.setenv(db_access.REQUIRE_RLS_ENV, "1")
    with caplog.at_level(logging.INFO, logger="db_access"):
        engine = db_access.connect_engine("sqlite://", purpose="local_market")
        with engine.connect() as conn:
            assert conn.execute(text("select 1")).scalar_one() == 1
        engine.dispose()
    assert any("local_market" in record.message for record in caplog.records)


@pytest.fixture
def local_rls_database(tmp_path):
    pgserver = pytest.importorskip("pgserver")
    server = pgserver.get_server(tmp_path / "pg", cleanup_mode="delete")
    url = make_url(db_access.psycopg2_url(server.get_uri()))
    admin = sqlalchemy.create_engine(url)
    try:
        with admin.begin() as conn:
            statements = (
                "create role rls_app login bypassrls",
                "create table tbill_purchases (account_id text)",
                "insert into tbill_purchases values ('a'), ('b')",
                "alter table tbill_purchases enable row level security",
                "create policy own_account on tbill_purchases "
                "using (account_id = current_setting('app.account_id', true))",
                "grant select on tbill_purchases to rls_app",
            )
            for statement in statements:
                conn.execute(text(statement))
        yield admin, url.set(username="rls_app").render_as_string(hide_password=False)
    finally:
        admin.dispose()
        server.cleanup()


def test_real_checkout_blocks_warns_and_recovers(
    local_rls_database, monkeypatch, caplog
):
    admin, uri = local_rls_database
    monkeypatch.setenv(db_access.REQUIRE_RLS_ENV, "1")
    events = []
    original = db_access._rls_facts

    def record_facts(dbapi_connection, table):
        facts = original(dbapi_connection, table)
        assert dbapi_connection.get_transaction_status() == TRANSACTION_STATUS_IDLE
        events.append(("RLS check", facts["protected"]))
        return facts

    monkeypatch.setattr(db_access, "_rls_facts", record_facts)
    engine = db_access.connect_engine(
        uri, purpose="ledger", pool_size=1, max_overflow=0
    )
    db_access.apply_account_context(engine, "a")

    @event.listens_for(engine, "before_cursor_execute")
    def record_app_query(*args):
        events.append("app SQL")

    query = text("select account_id from tbill_purchases order by account_id")
    try:
        assert events == []
        with pytest.raises(db_access.SchemaMissing, match="bypassrls"):
            with engine.connect() as conn:
                conn.execute(query)
        assert events == [("RLS check", False)]
        assert engine.pool.checkedout() == 0

        monkeypatch.setenv(db_access.REQUIRE_RLS_ENV, "0")
        with caplog.at_level(logging.ERROR, logger="db_access"):
            with engine.connect() as conn:
                assert conn.execute(query).scalars().all() == ["a", "b"]
        assert events[-2:] == [("RLS check", False), "app SQL"]
        assert any(
            record.message.startswith("RLS_UNPROTECTED")
            and "[ledger]" in record.message
            for record in caplog.records
        )

        # Strict mode rechecks even an already-pooled warning-mode connection.
        monkeypatch.setenv(db_access.REQUIRE_RLS_ENV, "1")
        with pytest.raises(db_access.SchemaMissing, match="bypassrls"):
            engine.connect()
        assert events[-1] == ("RLS check", False)
        assert engine.pool.checkedout() == 0

        with admin.begin() as conn:
            conn.execute(text("alter role rls_app nobypassrls"))
        for _ in range(2):
            with engine.connect() as conn:
                assert conn.execute(query).scalars().all() == ["a"]
            assert events[-2:] == [("RLS check", True), "app SQL"]
    finally:
        engine.dispose()
