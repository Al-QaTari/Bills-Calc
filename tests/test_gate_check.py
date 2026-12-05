"""Tests for the data-state gate and the workflow wiring around it.

The gate answers one question: is the stored data behind the last auction day
we know about? Every test here either checks that answer or checks that a
failure of the gate itself still ends in a scrape (fail open).
"""

from __future__ import annotations

import datetime as dt
import io
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import gate_check  # noqa: E402

CAIRO = ZoneInfo("Africa/Cairo")
ROOT = Path(__file__).resolve().parents[1]


def at(year, month, day, hour, minute=0):
    return dt.datetime(year, month, day, hour, minute, tzinfo=CAIRO)


# ---------------------------------------------------------------- expected day


@pytest.mark.parametrize(
    "now,expected",
    [
        # Thursday before the window opens: last Sunday is the newest auction
        (at(2026, 12, 3, 15, 59), dt.date(2026, 11, 29)),
        # Thursday at 16:00 exactly: today's auction counts
        (at(2026, 12, 3, 16, 0), dt.date(2026, 12, 3)),
        # Thursday late night: still today
        (at(2026, 12, 3, 23, 59), dt.date(2026, 12, 3)),
        # Friday morning after a missed Thursday: still Thursday
        (at(2026, 12, 4, 8, 0), dt.date(2026, 12, 3)),
        # Friday afternoon
        (at(2026, 12, 4, 17, 0), dt.date(2026, 12, 3)),
        # Saturday
        (at(2026, 12, 5, 12, 0), dt.date(2026, 12, 3)),
        # Sunday before the window: last Thursday
        (at(2026, 12, 6, 8, 0), dt.date(2026, 12, 3)),
        # Sunday after 16:00: today
        (at(2026, 12, 6, 16, 30), dt.date(2026, 12, 6)),
        # Monday: Sunday's auction
        (at(2026, 12, 7, 9, 0), dt.date(2026, 12, 6)),
        # Monday 00:30, a run that arrived just after midnight
        (at(2026, 12, 7, 0, 30), dt.date(2026, 12, 6)),
    ],
)
def test_expected_latest(now, expected):
    assert gate_check.expected_latest(now) == expected


def test_expected_latest_always_finds_a_day():
    for day in range(1, 29):
        now = at(2027, 2, day, 3, 0)
        assert gate_check.expected_latest(now) is not None


# --------------------------------------------------------------------- decide


def test_decide_behind_scrapes():
    run, why = gate_check.decide(at(2026, 12, 3, 17, 0), dt.date(2026, 11, 29))
    assert run is True and "behind" in why


def test_decide_current_skips():
    run, why = gate_check.decide(at(2026, 12, 4, 8, 0), dt.date(2026, 12, 3))
    assert run is False and "covers" in why


def test_decide_tolerates_one_day():
    # A holiday that moved the auction one day back still counts as current
    run, _ = gate_check.decide(at(2026, 12, 3, 17, 0), dt.date(2026, 12, 2))
    assert run is False


def test_decide_two_days_behind_scrapes():
    run, _ = gate_check.decide(at(2026, 12, 3, 17, 0), dt.date(2026, 12, 1))
    assert run is True


def test_decide_no_stored_data_scrapes():
    run, why = gate_check.decide(at(2026, 12, 4, 8, 0), None)
    assert run is True and "no stored" in why


def test_decide_stored_ahead_scrapes():
    run, why = gate_check.decide(at(2026, 12, 4, 8, 0), dt.date(2026, 12, 20))
    assert run is True and "ahead" in why


def test_decide_ignores_the_clock_beyond_the_window_rule():
    # Same stored state, wildly different arrival times: same answer
    stored = dt.date(2026, 11, 29)
    answers = {
        gate_check.decide(at(2026, 12, 4, 0, 30), stored)[0],
        gate_check.decide(at(2026, 12, 4, 7, 48), stored)[0],
        gate_check.decide(at(2026, 12, 4, 14, 20), stored)[0],
        gate_check.decide(at(2026, 12, 4, 23, 55), stored)[0],
    }
    assert answers == {True}


# ---------------------------------------------------------------- fail-open


def _run_main(monkeypatch, env, reader):
    monkeypatch.setattr(gate_check, "read_stored_latest", reader)
    out = io.StringIO()
    code = gate_check.main(env=env, stream=out, summary_path="")
    return code, out.getvalue()


@pytest.mark.parametrize(
    "exc",
    [
        OSError("connection refused"),
        TimeoutError("statement timeout"),
        RuntimeError("server closed the connection unexpectedly"),
        ImportError("No module named 'psycopg2'"),
        ValueError("could not parse date"),
    ],
)
def test_read_failure_always_scrapes(monkeypatch, exc):
    def boom(uri, timeout_s=10):
        raise exc

    code, out = _run_main(
        monkeypatch, {"EVENT": "schedule", "POSTGRES_URI": "postgres://x"}, boom
    )
    assert code == 0
    assert out.strip() == "run=true"


def test_empty_table_scrapes(monkeypatch):
    code, out = _run_main(
        monkeypatch,
        {"EVENT": "schedule", "POSTGRES_URI": "postgres://x"},
        lambda uri, timeout_s=10: None,
    )
    assert out.strip() == "run=true"


def test_missing_uri_scrapes(monkeypatch):
    code, out = _run_main(monkeypatch, {"EVENT": "schedule"}, lambda *a, **k: None)
    assert out.strip() == "run=true"


def test_manual_dispatch_always_scrapes(monkeypatch):
    def never_called(*a, **k):
        raise AssertionError("manual runs must not touch the database")

    code, out = _run_main(monkeypatch, {"EVENT": "workflow_dispatch"}, never_called)
    assert out.strip() == "run=true"


def test_skip_writes_false(monkeypatch):
    code, out = _run_main(
        monkeypatch,
        {"EVENT": "schedule", "POSTGRES_URI": "postgres://x"},
        lambda uri, timeout_s=10: dt.date(2026, 12, 3),
    )
    assert out.strip() == "run=false"


def test_gate_never_reads_the_repo_sqlite():
    source = (ROOT / "scripts" / "gate_check.py").read_text(encoding="utf-8")
    assert "sqlite" not in source.lower()
    assert "cbe_historical_data.db" not in source


# ------------------------------------------------------------ workflow wiring


def _workflow():
    with open(
        ROOT / ".github" / "workflows" / "scheduled_scrape.yml", encoding="utf-8"
    ) as fh:
        data = yaml.safe_load(fh)
    return data.get("on") or data.get(True), data


def test_cron_is_cairo_local():
    triggers, _ = _workflow()
    schedules = triggers["schedule"]
    assert all(s.get("timezone") == "Africa/Cairo" for s in schedules)
    crons = [s["cron"] for s in schedules]
    assert "7 16-23 * * 0,4" in crons
    assert "7 8,10,12 * * *" in crons


def test_gate_runs_the_state_script_and_not_a_clock():
    _, data = _workflow()
    gate = data["jobs"]["gate"]
    text = yaml.safe_dump(gate, allow_unicode=True)
    assert "gate_check.py" in text
    assert "HOUR" not in text
    assert "-eq 8" not in text
    assert gate["outputs"]["run"] == "${{ steps.check.outputs.run }}"


def test_gate_result_is_written_to_github_output():
    # Without this the job output is always empty and the gate never skips.
    _, data = _workflow()
    steps = data["jobs"]["gate"]["steps"]
    check = next(s for s in steps if s.get("id") == "check")
    assert 'gate_check.py >> "$GITHUB_OUTPUT"' in check["run"]


def test_telegram_check_does_not_block_the_data_commit_but_stays_red():
    _, data = _workflow()
    steps = data["jobs"]["scrape"]["steps"]
    names = [s.get("name", "") for s in steps]
    check = next(s for s in steps if s.get("id") == "tgcheck")
    assert check["continue-on-error"] is True
    commit = next(i for i, n in enumerate(names) if n.startswith("Commit and push"))
    fail = next(i for i, n in enumerate(names) if n.startswith("Fail the job"))
    assert fail > commit
    assert steps[fail]["if"] == "steps.tgcheck.outcome == 'failure'"
    assert "exit 1" in steps[fail]["run"]


def test_gated_dispatch_goes_through_the_data_check(monkeypatch):
    def fake_probe():
        return ""

    for env, expected_call in (
        ({"EVENT": "workflow_dispatch"}, False),
        ({"EVENT": "workflow_dispatch", "GATED": "false"}, False),
        ({"EVENT": "workflow_dispatch", "GATED": "true"}, True),
        ({"EVENT": "schedule"}, True),
    ):
        called = []
        monkeypatch.setattr(
            gate_check,
            "read_stored_latest",
            lambda uri, t=10: called.append(1) or dt.date(2026, 12, 3),
        )
        env = dict(env, POSTGRES_URI="postgresql://x")
        out = io.StringIO()
        gate_check.main(
            env=env,
            stream=out,
            summary_path=None,
            probe=fake_probe,
            now=dt.datetime(2026, 12, 5, 8, 7, tzinfo=gate_check.CAIRO),
        )
        assert bool(called) is expected_call
        if expected_call:
            assert out.getvalue().strip() == "run=false"
        else:
            assert out.getvalue().strip() == "run=true"


def test_workflow_passes_gated_input_to_the_gate():
    triggers, data = _workflow()
    assert "gated" in triggers["workflow_dispatch"]["inputs"]
    check = next(s for s in data["jobs"]["gate"]["steps"] if s.get("id") == "check")
    assert check["env"]["GATED"] == "${{ inputs.gated }}"


def test_scrape_is_fail_open_and_keeps_the_lock():
    _, data = _workflow()
    scrape = data["jobs"]["scrape"]
    assert scrape["if"] == "${{ !cancelled() && needs.gate.outputs.run != 'false' }}"
    assert scrape["concurrency"] == {
        "group": "data-commit",
        "cancel-in-progress": False,
    }


# ------------------------------------------------------- worst-case sequences


def simulate(arrivals, stored):
    """Replay arrival times through the gate, storing what each scrape would."""
    decisions = []
    for moment, available in arrivals:
        run, _ = gate_check.decide(moment, stored)
        if run and available is not None and available > stored:
            stored = available
        decisions.append(run)
    return decisions, stored


def test_two_days_of_drops_then_one_late_arrival():
    # Auction Thursday 3 Dec, nothing runs until Saturday 5 Dec 23:40
    arrivals = [(at(2026, 12, 5, 23, 40), dt.date(2026, 12, 3))]
    decisions, stored = simulate(arrivals, dt.date(2026, 11, 29))
    assert decisions == [True]
    assert stored == dt.date(2026, 12, 3)


def test_every_slot_three_hours_late():
    arrivals = [
        (at(2026, 12, 3, 19, 0), dt.date(2026, 12, 3)),
        (at(2026, 12, 3, 22, 0), dt.date(2026, 12, 3)),
        (at(2026, 12, 4, 2, 0), dt.date(2026, 12, 3)),
    ]
    decisions, _ = simulate(arrivals, dt.date(2026, 11, 29))
    assert decisions[0] is True
    assert decisions[1:] == [False, False]


def test_all_slots_at_once():
    arrivals = [(at(2026, 12, 3, 22, 0), dt.date(2026, 12, 3))] * 5
    decisions, _ = simulate(arrivals, dt.date(2026, 11, 29))
    assert decisions[0] is True
    assert decisions[1:] == [False] * 4


def test_dst_spring_forward_boundary():
    # Egypt moves to UTC+3 on the last Thursday of April
    before = at(2026, 4, 30, 15, 59)
    after = at(2026, 4, 30, 16, 0)
    assert gate_check.expected_latest(before) == dt.date(2026, 4, 26)
    assert gate_check.expected_latest(after) == dt.date(2026, 4, 30)


def test_dst_fall_back_boundary():
    # Egypt returns to UTC+2 on the last Thursday of October
    before = at(2026, 10, 29, 15, 59)
    after = at(2026, 10, 29, 16, 0)
    assert gate_check.expected_latest(before) == dt.date(2026, 10, 25)
    assert gate_check.expected_latest(after) == dt.date(2026, 10, 29)


def test_stale_repo_copy_keeps_scraping():
    # The committed SQLite froze at 29/11 while Neon moved on. Reading the repo
    # copy would keep saying "behind" and scraping; the gate reads Neon instead.
    frozen = dt.date(2026, 11, 29)
    arrivals = [
        (at(2026, 12, 4, 8, 0), dt.date(2026, 12, 3)),
        (at(2026, 12, 4, 10, 0), dt.date(2026, 12, 3)),
    ]
    decisions, _ = simulate(arrivals, frozen)
    assert decisions == [True, False]


def test_session_dates_out_of_order_still_compare():
    # max(to_date(...)) is order-independent: 29/11 > 26/11 whatever the text
    stored = max(dt.date(2026, 11, 26), dt.date(2026, 11, 29))
    run, _ = gate_check.decide(at(2026, 12, 3, 17, 0), stored)
    assert run is True


# ------------------------------------------------------------- the site probe

REAL_MARKUP = """
<table><thead><tr><th>91</th><th>364</th><th>182</th></tr></thead><tbody>
<tr class="content-height">
  <td class="column-width table-cell cell-text-left"> تاريخ الجلسة </td>
  <td class="column-width table-cell cell-text-center"> 03/12/2026 </td>
  <td class="column-width table-cell cell-text-center"> 03/12/2026 </td>
</tr>
<tr class="content-height">
  <td class="column-width table-cell cell-text-left"> تاريخ الإصدار </td>
  <td class="column-width table-cell cell-text-center"> 08/12/2026 </td>
  <td class="column-width table-cell cell-text-center"> 08/12/2026 </td>
</tr>
</tbody></table>
"""


def test_parse_reads_the_session_row_not_the_issue_row():
    assert gate_check.parse_latest_session_date(REAL_MARKUP) == dt.date(2026, 12, 3)


def test_parse_takes_the_newest_when_there_are_several_blocks():
    html = REAL_MARKUP + REAL_MARKUP.replace("03/12/2026", "29/11/2026")
    assert gate_check.parse_latest_session_date(html) == dt.date(2026, 12, 3)


@pytest.mark.parametrize(
    "html", ["", "<html><body>no table here</body></html>", "<table></table>"]
)
def test_parse_without_a_session_row_is_none(html):
    assert gate_check.parse_latest_session_date(html) is None


def run_gate(monkeypatch, now, stored, page):
    monkeypatch.setattr(
        gate_check, "read_stored_latest", lambda uri, timeout_s=10: stored
    )
    out = io.StringIO()
    code = gate_check.main(
        env={"EVENT": "schedule", "POSTGRES_URI": "postgres://x"},
        stream=out,
        summary_path="",
        probe=page,
        now=now,
    )
    return code, out.getvalue().strip()


def test_auction_published_on_a_tuesday(monkeypatch):
    # Tuesday: the calendar says nothing is due; the page has a new session
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 1, 17, 0),
        dt.date(2026, 11, 29),
        lambda: REAL_MARKUP.replace("03/12/2026", "01/12/2026"),
    )
    assert out == "run=true"


def test_auction_published_on_a_saturday(monkeypatch):
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 5, 17, 0),
        dt.date(2026, 12, 3),
        lambda: REAL_MARKUP.replace("03/12/2026", "05/12/2026"),
    )
    assert out == "run=true"


def test_site_ahead_of_the_database_on_a_quiet_wednesday(monkeypatch):
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 2, 9, 0),
        dt.date(2026, 11, 29),
        lambda: REAL_MARKUP.replace("03/12/2026", "01/12/2026"),
    )
    assert out == "run=true"


def test_page_without_a_date_falls_back_to_the_calendar(monkeypatch):
    # Friday, data already current, page unparsable: skip as before
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 4, 8, 0),
        dt.date(2026, 12, 3),
        lambda: "<html>maintenance</html>",
    )
    assert out == "run=false"


def test_probe_timeout_falls_back_to_the_calendar(monkeypatch):
    def boom():
        raise TimeoutError("timed out")

    code, out = run_gate(monkeypatch, at(2026, 12, 4, 8, 0), dt.date(2026, 12, 3), boom)
    assert out == "run=false"


def test_probe_older_than_the_database_does_not_scrape(monkeypatch):
    # Friday, data current, the page still shows the old session: no scrape
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 4, 8, 0),
        dt.date(2026, 12, 3),
        lambda: REAL_MARKUP.replace("03/12/2026", "29/11/2026"),
    )
    assert out == "run=false"


def test_probe_older_than_the_database_does_not_suppress_a_due_scrape(monkeypatch):
    # Thursday after 16:00, the page has not refreshed yet: the calendar still wins
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 3, 17, 0),
        dt.date(2026, 11, 29),
        lambda: REAL_MARKUP.replace("03/12/2026", "29/11/2026"),
    )
    assert out == "run=true"


def test_probe_is_not_called_when_the_calendar_already_scrapes(monkeypatch):
    def never():
        raise AssertionError("the probe must not run when a scrape is already due")

    code, out = run_gate(
        monkeypatch, at(2026, 12, 3, 17, 0), dt.date(2026, 11, 29), never
    )
    assert out == "run=true"


def test_normal_sunday_after_the_window_scrapes(monkeypatch):
    code, out = run_gate(
        monkeypatch,
        at(2026, 12, 6, 16, 30),
        dt.date(2026, 12, 3),
        lambda: REAL_MARKUP.replace("03/12/2026", "06/12/2026"),
    )
    assert out == "run=true"


def test_a_rejected_request_is_not_mistaken_for_a_page(monkeypatch):
    class Rejected:
        status = 200

        def read(self):
            return b"<html><title>Request Rejected</title></html>"

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(
        gate_check.urllib.request, "urlopen", lambda *a, **k: Rejected()
    )
    with pytest.raises(RuntimeError):
        gate_check.fetch_page()
    assert gate_check.probe_site_latest() is None


def test_alerts_job_cannot_replace_a_pending_scrape():
    # GitHub keeps ONE pending job per concurrency group and cancels the older one.
    # The alert re-check must not share the scrape's group.
    _, data = _workflow()
    scrape = data["jobs"]["scrape"]["concurrency"]["group"]
    alerts = data["jobs"]["alerts"]["concurrency"]["group"]
    assert scrape == "data-commit"
    assert alerts != scrape


def test_gate_job_uses_setup_python_and_plain_pip():
    _, data = _workflow()
    steps = data["jobs"]["gate"]["steps"]
    uses = [s.get("uses", "") for s in steps]
    assert any(u.startswith("actions/setup-python@") for u in uses)
    check = next(s for s in steps if s.get("id") == "check")
    assert "--break-system-packages" not in check["run"]
    assert "psycopg2-binary" in check["run"]


def test_required_secrets_are_checked_through_env_not_inlined_in_shell():
    _, data = _workflow()
    steps = data["jobs"]["scrape"]["steps"]
    verify = next(s for s in steps if s.get("name", "").startswith("Verify Core"))
    assert "secrets." not in verify["run"]
    assert set(verify["env"]) == {
        "POSTGRES_URI",
        "TELEGRAM_BOT_TOKEN",
        "TELEGRAM_CHAT_ID",
    }
