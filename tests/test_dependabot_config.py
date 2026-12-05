"""Dependabot config: monthly, both ecosystems kept, major bumps ignored."""

from pathlib import Path

import yaml

CONFIG = Path(__file__).resolve().parent.parent / ".github" / "dependabot.yml"


def _blocks():
    doc = yaml.safe_load(CONFIG.read_text(encoding="utf-8"))
    assert doc["version"] == 2
    blocks = {b["package-ecosystem"]: b for b in doc["updates"]}
    assert blocks, "no update blocks found"
    return blocks


def test_both_ecosystems_present():
    assert set(_blocks()) == {"pip", "github-actions"}


def test_each_block_is_monthly_at_root():
    for name, block in _blocks().items():
        assert block["directory"] == "/", name
        assert block["schedule"]["interval"] == "monthly", name


def test_major_updates_ignored_everywhere():
    for name, block in _blocks().items():
        ignored = block["ignore"]
        assert [i["dependency-name"] for i in ignored] == ["*"], name
        assert [i["update-types"] for i in ignored] == [
            ["version-update:semver-major"]
        ], name


def test_file_uses_lf_and_is_utf8():
    raw = CONFIG.read_bytes()
    raw.decode("utf-8")
    assert b"\r" not in raw
