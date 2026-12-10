"""ALERTS_ENABLED: قراءة واحدة متسقة في كل مكان.

القاعدة: المتغير مش موجود = مفعّل، وقيمة فاضية = معطّل. قبل كده telegram_health
كان بيقرا الفاضي "true" وupdate_data وalert_retry بيقروه "false"، فالملخص كان يقول
«التنبيهات شغالة» والتشغيلة مش بتبعت حاجة. وكمان المتغير ما كانش بيتـمرّر لخطوة
التحديث أصلًا، فالمفتاح كان مش مؤثر فيها (مراجعة 2026-12-09).
"""

import os
import sys

import pytest

import constants as C
import update_data as ud

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import alert_retry  # noqa: E402
import sync_sqlite_copy  # noqa: E402
import telegram_health  # noqa: E402

yaml = pytest.importorskip("yaml")

CASES = [
    ({}, True),  # مش موجود: الافتراضي مفعّل
    ({"ALERTS_ENABLED": ""}, False),  # سر فاضي: معطّل
    ({"ALERTS_ENABLED": "  "}, False),
    ({"ALERTS_ENABLED": "true"}, True),
    ({"ALERTS_ENABLED": "TRUE"}, True),
    ({"ALERTS_ENABLED": "false"}, False),
    ({"ALERTS_ENABLED": "1"}, False),
]

DISABLED_SUMMARY = "التنبيهات معطلة (ALERTS_ENABLED)"


class _Adapter:
    engine = None

    def check_yield_changes(self, threshold_percent=0.5):
        return []


def _apply(monkeypatch, env):
    monkeypatch.delenv("ALERTS_ENABLED", raising=False)
    for key, value in env.items():
        monkeypatch.setenv(key, value)


@pytest.mark.parametrize("env,expected", CASES)
def test_the_readers_agree(env, expected):
    assert C.alerts_enabled(env) is expected
    assert telegram_health.alerts_enabled(env) is expected
    assert sync_sqlite_copy.alerts_enabled(env) is expected


@pytest.mark.parametrize("env,expected", CASES)
def test_update_data_uses_the_same_rule(env, expected, monkeypatch):
    _apply(monkeypatch, env)
    built = []
    monkeypatch.setattr(ud, "AlertManager", lambda **k: built.append(k))
    ud.ALERT_SUMMARY = None

    ud._check_and_send_telegram_alerts_blocking(_Adapter())

    if expected:
        assert ud.ALERT_SUMMARY != DISABLED_SUMMARY
        assert built  # الفحص اتنفّذ فعلًا
    else:
        assert ud.ALERT_SUMMARY == DISABLED_SUMMARY
        assert not built  # ولا لمس AlertManager


@pytest.mark.parametrize("env,expected", CASES)
def test_alert_retry_uses_the_same_rule(env, expected, capsys):
    base = {"POSTGRES_URI": ""}
    base.update(env)
    assert alert_retry.main(env=base) == 0
    out = capsys.readouterr().out
    assert ("alerts disabled" in out) is (not expected)


def test_the_scrape_step_gets_alerts_enabled():
    """الخطوة اللي بتبعت تنبيهات العائد لازم تستقبل ALERTS_ENABLED.

    قبل كده المتغير ما كانش بيتـمرّر للخطوة دي، فupdate_data كانت تاخد الافتراضي
    "true" دايمًا والمفتاح ما كانش بيأثر في التشغيلة المجدولة.
    """
    path = os.path.join(ROOT, ".github", "workflows", "scheduled_scrape.yml")
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    steps = doc["jobs"]["scrape"]["steps"]
    step = next(s for s in steps if s.get("name") == "Run data update script")
    assert "ALERTS_ENABLED" in step["env"]
    assert "secrets.ALERTS_ENABLED" in step["env"]["ALERTS_ENABLED"]


def test_a_disabled_empty_secret_is_reported_as_disabled(capsys):
    """الملخص لازم يقول الحقيقة: سر فاضي = التنبيهات مقفولة، مع سبب واضح."""
    assert telegram_health.main(env={"ALERTS_ENABLED": ""}, config_only=True) == 0
    out = capsys.readouterr().out
    assert "enabled=False" in out
    assert "disabled" in out and "empty" in out
