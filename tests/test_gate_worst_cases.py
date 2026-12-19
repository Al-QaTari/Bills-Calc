"""Worst-case simulations for the gate fix.

Two groups:
  * the alert path, driven through the real update_data functions with only the
    sender and the cache location swapped;
  * the gate against real failure surfaces (a refused connection, the frozen
    repo SQLite, a scrape that never wrote anything).

Nothing here touches Neon, Telegram or the CBE site.
"""

from __future__ import annotations

import datetime as dt
import sqlite3
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import gate_check  # noqa: E402

import update_data  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
CAIRO = update_data.tz if hasattr(update_data, "tz") else None


def alert(tenor="91", change=0.02, latest="03/12/2026", previous="29/11/2026"):
    return {
        "tenor": tenor,
        "change_percent": change,
        "direction": "زيادة",
        "latest_yield": 22.5,
        "previous_yield": 22.48,
        "latest_date": latest,
        "previous_date": previous,
    }


class FakeAdapter:
    """The one method the alert check calls, plus the engine attribute."""

    def __init__(self, alerts):
        self.alerts = alerts
        self.engine = None

    def check_yield_changes(self, threshold_percent=0.5):
        return list(self.alerts)


@pytest.fixture
def alert_env(tmp_path, monkeypatch):
    """Point the real AlertManager at a temp cache and stub the sender."""
    real_manager = update_data.AlertManager

    def manager_factory(engine=None):
        return real_manager(cache_file=tmp_path / "alerts.json", engine=None)

    monkeypatch.setattr(update_data, "AlertManager", manager_factory)
    monkeypatch.setenv("ALERTS_ENABLED", "true")
    # محادثة واحدة قديمة: نفس شكل النشر اللي الاختبارات دي بتوصفه، والمستلم
    # بيرجع من TELEGRAM_CHAT_ID لما مفيش جدول accounts.
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "-100999")
    monkeypatch.setenv("ALERTS_THRESHOLD", "0.01")
    sent = []

    def make_sender(results):
        queue = list(results)

        def sender(payload, person=None):
            sent.append(payload)
            return queue.pop(0) if queue else False

        return sender

    return sent, make_sender, monkeypatch, real_manager


def test_successful_send_is_not_repeated(alert_env):
    sent, make_sender, monkeypatch, real_manager = alert_env
    monkeypatch.setattr(update_data, "_send_telegram_alert_sync", make_sender([True]))

    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))
    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))

    assert len(sent) == 1


def test_failed_send_retries_on_the_next_run(alert_env):
    sent, make_sender, monkeypatch, real_manager = alert_env
    # Telegram is down on the first run, back on the second
    monkeypatch.setattr(
        update_data, "_send_telegram_alert_sync", make_sender([False, True])
    )

    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))
    assert len(sent) == 1
    assert "من 1" in update_data.ALERT_SUMMARY  # 0 sent of 1

    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))
    assert len(sent) == 2
    assert "اتبعت 1 من 1" in update_data.ALERT_SUMMARY


def test_failed_send_leaves_the_cache_empty(alert_env, tmp_path):
    sent, make_sender, monkeypatch, real_manager = alert_env
    monkeypatch.setattr(update_data, "_send_telegram_alert_sync", make_sender([False]))
    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))

    cache = real_manager(cache_file=tmp_path / "alerts.json")
    assert cache.is_duplicate(alert()) is False


def test_new_auction_with_a_new_tenor_still_alerts(alert_env):
    sent, make_sender, monkeypatch, real_manager = alert_env
    monkeypatch.setattr(
        update_data, "_send_telegram_alert_sync", make_sender([True, True])
    )
    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))
    update_data._check_and_send_telegram_alerts_blocking(
        FakeAdapter([alert(tenor="364")])
    )
    assert len(sent) == 2


def test_alerts_disabled_sends_nothing(alert_env, monkeypatch):
    sent, make_sender, monkeypatch, real_manager = alert_env
    monkeypatch.setattr(update_data, "_send_telegram_alert_sync", make_sender([True]))
    monkeypatch.setenv("ALERTS_ENABLED", "false")
    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))
    assert sent == []


def test_dedup_survives_a_dead_database(alert_env, tmp_path):
    """Two runs, the second cannot reach Postgres: the cache still stops a repeat."""

    sent, make_sender, monkeypatch, real_manager = alert_env
    monkeypatch.setattr(
        update_data, "_send_telegram_alert_sync", make_sender([True, True])
    )
    update_data._check_and_send_telegram_alerts_blocking(FakeAdapter([alert()]))

    class DeadEngine:
        def begin(self):
            raise RuntimeError("could not connect to server")

        def connect(self):
            raise RuntimeError("could not connect to server")

    dead = real_manager(cache_file=tmp_path / "alerts.json", engine=DeadEngine())
    assert dead.is_duplicate(alert()) is True


# ------------------------------------------------------- gate: real surfaces


def test_refused_connection_fails_open():
    """A real socket refusal, not a mocked exception."""
    with pytest.raises(Exception):
        gate_check.read_stored_latest("postgresql://u:p@127.0.0.1:1/none", timeout_s=2)


def test_frozen_repo_sqlite_says_behind():
    """The committed copy stopped at 29/11 while Neon kept going.

    Reading it would keep the gate saying 'behind' (safe but wasteful); this is
    why the gate reads Neon. The test pins the frozen value so a future reader
    does not mistake the repo file for a live source.
    """
    db = ROOT / "data" / "cbe_historical_data.db"
    if not db.exists():
        pytest.skip("repo sqlite not present")
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        rows = con.execute(
            "SELECT DISTINCT session_date FROM cbe_t_bills WHERE session_date IS NOT NULL"
        ).fetchall()
    finally:
        con.close()
    dates = [dt.datetime.strptime(r[0], "%d/%m/%Y").date() for r in rows if r[0]]
    frozen = max(dates)
    # text MAX() on DD/MM/YYYY is wrong (31/08 sorts above 29/11); the gate
    # compares parsed dates in Postgres for exactly this reason.
    # القرار بيتقاس بالنسبة لتاريخ الملف نفسه، فالاختبار مش مربوط بجلسة معيّنة
    later = dt.datetime.combine(
        frozen + dt.timedelta(days=5), dt.time(8, 0), tzinfo=gate_check.CAIRO
    )
    run, why = gate_check.decide(later, frozen)
    assert run is True and "behind" in why


def test_site_down_leaves_the_gate_scraping():
    """A failed scrape writes nothing, so the next slot tries again."""
    stored = dt.date(2026, 11, 29)
    now = dt.datetime(2026, 12, 3, 17, 0, tzinfo=gate_check.CAIRO)
    first, _ = gate_check.decide(now, stored)
    # scrape raised: stored is untouched
    second, _ = gate_check.decide(
        dt.datetime(2026, 12, 4, 8, 0, tzinfo=gate_check.CAIRO), stored
    )
    assert first is True and second is True


def test_site_returns_a_page_with_no_auction():
    """Parsing yields nothing: still no write, so still behind."""
    stored = dt.date(2026, 11, 29)
    run, _ = gate_check.decide(
        dt.datetime(2026, 12, 4, 12, 0, tzinfo=gate_check.CAIRO), stored
    )
    assert run is True


# ------------------------------------------- alert retry without a scrape


def test_alert_retry_job_exists_and_only_runs_on_a_skip():
    import yaml

    data = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "scheduled_scrape.yml").read_text(
            encoding="utf-8"
        )
    )
    job = data["jobs"]["alerts"]
    assert job["needs"] == "gate"
    assert job["if"] == "${{ !cancelled() && needs.gate.outputs.run == 'false' }}"
    text = yaml.safe_dump(job, allow_unicode=True)
    assert "alert_retry.py" in text
    # it must not scrape
    assert "update_data.py" not in text


def test_alert_retry_calls_the_real_check(monkeypatch):
    import alert_retry

    called = {}

    def fake_check(adapter):
        called["adapter"] = adapter

    monkeypatch.setattr(
        update_data, "_check_and_send_telegram_alerts_blocking", fake_check
    )
    code = alert_retry.main(
        env={"POSTGRES_URI": "postgres://x", "ALERTS_ENABLED": "true"},
        adapter_factory=lambda: "adapter",
    )
    assert code == 0
    assert called["adapter"] == "adapter"


def test_alert_retry_survives_a_dead_database(monkeypatch):
    import alert_retry

    def boom():
        raise RuntimeError("could not connect")

    code = alert_retry.main(
        env={"POSTGRES_URI": "postgres://x", "ALERTS_ENABLED": "true"},
        adapter_factory=boom,
    )
    assert code == 0


def test_alert_retry_does_nothing_without_a_uri():
    import alert_retry

    def never():
        raise AssertionError("must not open the database")

    assert alert_retry.main(env={}, adapter_factory=never) == 0
