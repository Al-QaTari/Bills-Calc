"""قراءة سجل التنبيهات: ما تفشلش بصمت، وما تكتبش رابط القاعدة في اللوج.

`AlertManager._db_has` كان بيسجل نص الاستثناء كامل (وفيه رابط القاعدة اللي فيه
كلمة السر)، وفي اللوحة كان بيطلّع الاستثناء من غير ما يمسكه أصلًا. الاتنين
بقوا يسجلوا نوع الاستثناء بس، ويسجلوا الخطر الحقيقي: التنبيه ممكن يتعاد.
"""

from __future__ import annotations

import logging

import secret_admin_panel as sap
import update_data as u


class _LeakyEngine:
    """محرك بيفشل برسالة فيها رابط القاعدة وكلمة السر، زي سواقة بوستجريس."""

    dialect = None

    def connect(self):
        raise RuntimeError(
            "could not connect: postgresql://bills:sup3r-s3cret@db.example.test:5432/bills"
        )

    def begin(self):
        raise RuntimeError(
            "could not connect: postgresql://bills:sup3r-s3cret@db.example.test:5432/bills"
        )


def _assert_clean(caplog):
    assert "sup3r-s3cret" not in caplog.text
    assert "postgresql://" not in caplog.text
    assert "db.example.test" not in caplog.text


def test_the_runner_does_not_log_the_database_url_and_says_the_alert_repeats(
    tmp_path, caplog, monkeypatch
):
    monkeypatch.setattr(u.db_access, "require_schema", lambda *a, **k: None)
    manager = u.AlertManager(cache_file=tmp_path / "c.json", engine=_LeakyEngine())
    manager.engine = _LeakyEngine()
    with caplog.at_level(logging.WARNING):
        assert manager._db_has("h-1") is False
    _assert_clean(caplog)
    assert "RuntimeError" in caplog.text
    assert "هيتعاد إرساله" in caplog.text
    # والفشل مسجل كخطأ، مش تحذير بيتوه
    assert any(record.levelno >= logging.ERROR for record in caplog.records)


def test_the_panel_does_not_crash_and_does_not_log_the_url(caplog, monkeypatch):
    monkeypatch.setattr(sap.db_access, "require_schema", lambda *a, **k: None)
    manager = sap.AlertManager(engine=_LeakyEngine())
    manager.engine = _LeakyEngine()
    with caplog.at_level(logging.WARNING):
        assert manager._db_has("h-2") is False  # مفيش استثناء بيطلع
    _assert_clean(caplog)
    assert "RuntimeError" in caplog.text
    assert any(record.levelno >= logging.ERROR for record in caplog.records)


def test_a_working_read_is_still_a_working_read(tmp_path):
    from sqlalchemy import create_engine, text

    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.execute(
            text(
                "create table sent_alerts (alert_hash varchar(64) primary key, sent_at text)"
            )
        )
        conn.execute(text("insert into sent_alerts values ('known','2026-01-01')"))
    manager = u.AlertManager(cache_file=tmp_path / "ok.json", engine=engine)
    assert manager._db_has("known") is True
    assert manager._db_has("new") is False
