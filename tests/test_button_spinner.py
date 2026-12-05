"""Spinner inside update buttons: CSS only, shown only while an update runs."""

import update_runner
import utils
from ui import home_page


class _St:
    def __init__(self):
        self.calls = []

    def markdown(self, html, unsafe_allow_html=False):
        self.calls.append(html)


def test_spinner_css_targets_button_keys(monkeypatch):
    fake = _St()
    monkeypatch.setattr(utils, "st", fake)
    utils.render_button_spinner("update_button_real", "admin_update_run")
    css = fake.calls[0]
    assert ".st-key-update_button_real button > div::before" in css
    assert ".st-key-admin_update_run button > div::before" in css
    assert "animation:bcBtnSpin" in css and "<script" not in css


def test_no_keys_no_output(monkeypatch):
    fake = _St()
    monkeypatch.setattr(utils, "st", fake)
    utils.render_button_spinner()
    assert fake.calls == []


def test_spinner_only_while_running(monkeypatch):
    seen = []
    monkeypatch.setattr(home_page, "render_button_spinner", lambda *k: seen.append(k))
    monkeypatch.setattr(home_page, "_update_progress_poller", lambda: None)
    monkeypatch.setattr(
        update_runner, "get_state", lambda: {"status": "running", "run_id": 1}
    )
    home_page.render_update_status()
    assert seen and "update_button_real" in seen[0]
    seen.clear()
    monkeypatch.setattr(
        update_runner, "get_state", lambda: {"status": "success", "run_id": 1}
    )
    monkeypatch.setattr(home_page.st, "session_state", {"update_seen_run": 1})
    home_page.render_update_status()
    assert seen == []
