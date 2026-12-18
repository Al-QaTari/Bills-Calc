"""Dependabot config: monthly, every ecosystem kept, major bumps ignored.

من 2026-12-17 فيه ثلاثة أنظمة: pip وgithub-actions على جذر المستودع، وnpm على
`api/` (الـ Worker ليه `package.json` و`package-lock.json` هناك). غلط الدليل في
بلوك npm معناه مسح شجرة غلط أو مسح من غير ما يلاقي الملفات، فالاختبار بيثبت الدليل
لكل نظام مش وجود البلوك بس.
"""

from pathlib import Path

import yaml

CONFIG = Path(__file__).resolve().parent.parent / ".github" / "dependabot.yml"

# الدليل المتوقع لكل نظام. npm بيخص واجهة api/، والباقي على الجذر.
EXPECTED_DIRECTORIES = {
    "pip": "/",
    "github-actions": "/",
    "npm": "/api",
}


def _blocks():
    doc = yaml.safe_load(CONFIG.read_text(encoding="utf-8"))
    assert doc["version"] == 2
    blocks = {b["package-ecosystem"]: b for b in doc["updates"]}
    assert blocks, "no update blocks found"
    return blocks


def test_every_ecosystem_is_present():
    assert set(_blocks()) == set(EXPECTED_DIRECTORIES)


def test_each_block_is_monthly_and_points_at_its_own_directory():
    for name, block in _blocks().items():
        assert block["directory"] == EXPECTED_DIRECTORIES[name], name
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
