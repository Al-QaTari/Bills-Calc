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
    """كل نظام بيستثني الـmajor، وأي استثناء تاني لازم يكون مذكور هنا بالاسم."""
    allowed_extra = {"numpy"}
    for name, block in _blocks().items():
        ignored = block["ignore"]
        majors = [
            entry
            for entry in ignored
            if entry.get("dependency-name") == "*"
            and "version-update:semver-major" in (entry.get("update-types") or [])
        ]
        assert len(majors) == 1, name
        # استثناء صامت لنسخة معينة مش مسموح: أي اسم غير "*" لازم يكون في
        # القائمة المسموحة فوق، وإلا الاختبار بيفشل بدل ما يعدّي في صمت.
        assert {
            entry.get("dependency-name")
            for entry in ignored
            if entry.get("dependency-name") != "*"
        } <= allowed_extra, name


def test_numpy_is_held_below_the_python_312_floor():
    """numpy 2.5 وطالع بيطلب Python >=3.12 (بيانات PyPI)، والـCI بيشغّل 3.11."""
    held = [
        entry
        for entry in _blocks()["pip"]["ignore"]
        if entry.get("dependency-name") == "numpy"
    ]
    assert len(held) == 1, "the numpy hold must be one entry in the pip block"
    assert held[0]["versions"] == [">=2.5"], held[0]
    # مش استثناء لتحديثات الأمان: القيد على النسخة بس.
    assert "update-types" not in held[0], held[0]


def test_file_uses_lf_and_is_utf8():
    raw = CONFIG.read_bytes()
    raw.decode("utf-8")
    assert b"\r" not in raw
