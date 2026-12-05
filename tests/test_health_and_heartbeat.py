"""Tests for the dead-man's switch, the Telegram health check and the
commit-message helper, plus the workflow wiring that runs them."""

from __future__ import annotations

import io
import json
import sqlite3
import sys
import urllib.error
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import heartbeat  # noqa: E402
import latest_session  # noqa: E402
import telegram_health  # noqa: E402

# ------------------------------------------------------------ dead-man switch


def test_no_url_is_reported_not_hidden(tmp_path, monkeypatch, capsys):
    summary = tmp_path / "s.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    called = []
    assert heartbeat.main(env={}, ping=called.append) == 0
    assert called == []
    assert "not configured" in summary.read_text(encoding="utf-8")


def test_ping_on_success(tmp_path, monkeypatch):
    summary = tmp_path / "s.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    called = []
    code = heartbeat.main(
        env={"DEADMAN_URL": "https://hc.example/abc"}, ping=called.append
    )
    assert code == 0
    assert called == ["https://hc.example/abc"]


def test_failed_run_pings_the_fail_url():
    called = []
    heartbeat.main(
        env={"DEADMAN_URL": "https://hc.example/abc", "JOB_STATUS": "failure"},
        ping=called.append,
    )
    assert called == ["https://hc.example/abc/fail"]


def test_skipped_run_is_not_a_failure():
    called = []
    heartbeat.main(
        env={"DEADMAN_URL": "https://hc.example/abc/", "JOB_STATUS": "skipped"},
        ping=called.append,
    )
    assert called == ["https://hc.example/abc"]


def test_ping_failure_never_fails_the_job(tmp_path, monkeypatch):
    summary = tmp_path / "s.md"
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    attempts = []

    def boom(url):
        attempts.append(url)
        raise OSError("network down")

    monkeypatch.setattr(heartbeat.time, "sleep", lambda s: None)
    assert heartbeat.main(env={"DEADMAN_URL": "https://hc.example/abc"}, ping=boom) == 0
    assert len(attempts) == heartbeat.RETRIES + 1
    assert "ping failed" in summary.read_text(encoding="utf-8")


# --------------------------------------------------------- telegram health


class FakeResponse:
    def __init__(self, body):
        self._body = json.dumps(body).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def opener_for(answers):
    """answers: method name -> body dict, or an exception instance."""

    def opener(request, timeout=None):
        method = request.full_url.rsplit("/", 1)[-1]
        answer = answers[method]
        if isinstance(answer, Exception):
            raise answer
        return FakeResponse(answer)

    return opener


def test_config_only_never_calls_telegram(capsys):
    def opener(request, timeout=None):
        raise AssertionError("config-only must not touch the network")

    assert (
        telegram_health.main(
            env={"ALERTS_THRESHOLD": "0.01"}, opener=opener, config_only=True
        )
        == 0
    )
    out = capsys.readouterr().out
    assert "enabled=True" in out and "threshold=0.01" in out


def test_disabled_alerts_are_announced(capsys):
    def opener(request, timeout=None):
        raise AssertionError("disabled alerts must not call Telegram")

    env = {
        "ALERTS_ENABLED": "false",
        "TELEGRAM_BOT_TOKEN": "t",
        "TELEGRAM_CHAT_ID": "1",
    }
    assert telegram_health.main(env=env, opener=opener) == 0
    assert "disabled" in capsys.readouterr().out
    assert telegram_health.main(env=env, opener=opener, config_only=True) == 0


def test_bad_threshold_is_called_out(capsys):
    assert telegram_health.main(env={"ALERTS_THRESHOLD": "نص"}, config_only=True) == 0
    out = capsys.readouterr().out
    assert "not a number" in out and "threshold=0.5" in out


def test_rejected_token_fails_the_job(capsys):
    err = urllib.error.HTTPError(
        "https://api.telegram.org/botx/getMe",
        401,
        "Unauthorized",
        {},
        io.BytesIO(b'{"ok":false,"description":"Unauthorized"}'),
    )
    env = {"TELEGRAM_BOT_TOKEN": "bad", "TELEGRAM_CHAT_ID": "1"}
    assert telegram_health.main(env=env, opener=opener_for({"getMe": err})) == 1
    assert "::error::" in capsys.readouterr().out


def test_rejected_chat_fails_the_job(capsys):
    err = urllib.error.HTTPError(
        "https://api.telegram.org/botx/getChat",
        400,
        "Bad Request",
        {},
        io.BytesIO(b'{"ok":false,"description":"Bad Request: chat not found"}'),
    )
    env = {"TELEGRAM_BOT_TOKEN": "good", "TELEGRAM_CHAT_ID": "999"}
    answers = {"getMe": {"ok": True}, "getChat": err}
    assert telegram_health.main(env=env, opener=opener_for(answers)) == 1
    assert "chat id" in capsys.readouterr().out


def test_not_ok_body_fails_the_job(capsys):
    answers = {
        "getMe": {"ok": False, "description": "Not Found"},
        "getChat": {"ok": True},
    }
    env = {"TELEGRAM_BOT_TOKEN": "bad", "TELEGRAM_CHAT_ID": "1"}
    assert telegram_health.main(env=env, opener=opener_for(answers)) == 1
    assert "::error::" in capsys.readouterr().out


def test_network_error_warns_but_does_not_fail(capsys):
    env = {"TELEGRAM_BOT_TOKEN": "good", "TELEGRAM_CHAT_ID": "1"}
    answers = {"getMe": OSError("dns"), "getChat": {"ok": True}}
    assert telegram_health.main(env=env, opener=opener_for(answers)) == 0
    assert "::warning::" in capsys.readouterr().out


def test_missing_credentials_fail(capsys):
    assert telegram_health.main(env={"TELEGRAM_BOT_TOKEN": ""}, opener=None) == 1
    assert "empty" in capsys.readouterr().out


def test_healthy_credentials_pass(capsys):
    answers = {"getMe": {"ok": True}, "getChat": {"ok": True}}
    env = {"TELEGRAM_BOT_TOKEN": "good", "TELEGRAM_CHAT_ID": "1"}
    assert telegram_health.main(env=env, opener=opener_for(answers)) == 0
    assert "accepted" in capsys.readouterr().out


# -------------------------------------------------------- commit message helper


def test_latest_session_from_the_repo_copy():
    """بيقري نسخة الريبو ويرجّع أحدث جلسة فيها.

    الملف بيتحدّث مع كل جلسة جديدة، فالمقارنة بتتم مع أقصى تاريخ محسوب من نفس
    الملف (بترتيب التواريخ) مش مع تاريخ مثبّت في الاختبار.
    """
    db = ROOT / "data" / "cbe_historical_data.db"
    if not db.exists():
        pytest.skip("repo sqlite not present")
    con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    try:
        rows = con.execute(
            "SELECT session_date FROM cbe_t_bills WHERE session_date IS NOT NULL"
        ).fetchall()
    finally:
        con.close()
    dates = [r[0] for r in rows if r[0]]
    assert dates, "repo sqlite has no sessions"
    newest = max(dates, key=lambda s: (s[6:10], s[3:5], s[0:2]))
    assert latest_session.latest_session() == newest


def test_latest_session_parses_dates_not_text(tmp_path):
    db = tmp_path / "x.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE cbe_t_bills (session_date TEXT)")
    con.executemany(
        "INSERT INTO cbe_t_bills VALUES (?)",
        [("31/08/2026",), ("29/11/2026",), ("26/11/2026",)],
    )
    con.commit()
    con.close()
    # a text MAX() would answer 31/08/2026
    assert latest_session.latest_session(db) == "29/11/2026"


def test_latest_session_missing_file(tmp_path):
    assert latest_session.latest_session(tmp_path / "nope.db") == "unknown"


# ------------------------------------------------------------ workflow wiring


def _workflow():
    data = yaml.safe_load(
        (ROOT / ".github" / "workflows" / "scheduled_scrape.yml").read_text(
            encoding="utf-8"
        )
    )
    return data["jobs"]


def test_scrape_job_has_a_timeout():
    assert _workflow()["scrape"]["timeout-minutes"] == 20


def test_every_job_that_can_send_checks_the_credentials():
    jobs = _workflow()
    for name in ("scrape", "alerts"):
        steps = [s.get("name", "") for s in jobs[name]["steps"]]
        assert "Validate Telegram credentials" in steps, name


def test_gate_reports_the_alerting_configuration():
    steps = _workflow()["gate"]["steps"]
    names = [s.get("name", "") for s in steps]
    assert "Report the alerting configuration" in names
    checkout = next(s for s in steps if s.get("name", "").startswith("Check out"))
    assert "scripts/heartbeat.py" in checkout["with"]["sparse-checkout"]
    assert "scripts/telegram_health.py" in checkout["with"]["sparse-checkout"]


def test_gate_pings_the_dead_man_even_when_it_fails():
    steps = _workflow()["gate"]["steps"]
    ping = next(s for s in steps if s.get("name") == "Dead-man ping")
    assert ping["if"] == "always()"
    assert ping["env"]["JOB_STATUS"] == "${{ job.status }}"


def test_commit_message_names_the_session():
    steps = _workflow()["scrape"]["steps"]
    commit = next(s for s in steps if s.get("name", "").startswith("Commit and push"))
    assert "steps.session.outputs.date" in commit["with"]["commit_message"]


def test_a_broken_token_cannot_block_data_collection():
    names = [s.get("name", "") for s in _workflow()["scrape"]["steps"]]
    assert names.index("Validate Telegram credentials") > names.index(
        "Run data update script"
    )
