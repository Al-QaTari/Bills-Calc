"""Item 7: the fan-out's in-app rows.

The database guarantees one row per (account, event) - that is the pglite test
`notification-writers.test.ts`. What is checked here is the half Python owns: the
key it hands over is stable across runs, the account is the recipient's own, and a
missing engine is not an exception in the middle of an alert run.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import alert_fanout  # noqa: E402


class _Recorder:
    def __init__(self) -> None:
        self.calls = []

    def execute(self, statement, params=None):  # noqa: ANN001
        self.calls.append((str(statement), dict(params or {})))
        return None


class _Engine:
    def __init__(self, recorder: _Recorder) -> None:
        self.recorder = recorder

    def begin(self):
        recorder = self.recorder

        class _Ctx:
            def __enter__(self):
                return recorder

            def __exit__(self, *exc):  # noqa: ANN002
                return False

        return _Ctx()


def _person(account_id="11111111-1111-4111-8111-111111111111", is_admin=False):
    return alert_fanout.Recipient(
        account_id=account_id,
        chat_id="123",
        notify_market=True,
        notify_maturity=True,
        is_admin=is_admin,
    )


def test_write_notification_uses_the_function_and_the_recipient():
    recorder = _Recorder()
    person = _person()
    ok = alert_fanout.write_notification(
        _Engine(recorder),
        person,
        category="market",
        title="تغيّر في عائد السوق",
        subtitle="أجل 91 يوم",
        key="abc123",
    )
    assert ok is True
    statement, params = recorder.calls[0]
    assert "write_notification" in statement
    assert params["account"] == person.account_id
    assert params["category"] == "market"
    assert params["key"] == "abc123"


def test_the_same_event_hands_over_the_same_key_twice():
    """Two runs of the workflow, one row: the key is derived, not random."""
    person = _person()
    base = "0f1e2d3c4b5a69788796a5b4c3d2e1f0"
    first = alert_fanout.dedupe_key(base, person)
    second = alert_fanout.dedupe_key(base, person)
    assert first == second
    # And two accounts do not share a key, or the first would silence the second.
    assert (
        alert_fanout.dedupe_key(base, _person("22222222-2222-4222-8222-222222222222"))
        != first
    )


def test_no_engine_is_false_not_an_exception():
    assert (
        alert_fanout.write_notification(
            None, _person(), category="market", title="أ", subtitle="ب", key="k"
        )
        is False
    )


def test_an_account_without_an_id_writes_nothing():
    recorder = _Recorder()
    legacy = alert_fanout.Recipient(
        account_id=None,
        chat_id="1",
        notify_market=True,
        notify_maturity=True,
        is_admin=True,
    )
    assert (
        alert_fanout.write_notification(
            _Engine(recorder),
            legacy,
            category="market",
            title="أ",
            subtitle="ب",
            key="k",
        )
        is False
    )
    assert recorder.calls == []
