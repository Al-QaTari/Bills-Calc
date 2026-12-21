"""سكربت إعادة تسجيل الويب هوك (البند 43): الفحوصات اللي قبل أي نداء شبكة.

السر بقى في هيدر تيليجرام بدل المسار، والسكربت هو اللي بيسجّله. الاختبار هنا
بيغطي الرفض اللي بيحصل قبل ما أي حاجة تتبعت لتيليجرام: توكن ناقص، سر فيه حروف
مش مسموحة، ورابط لسه فيه السر.
"""

from __future__ import annotations

import os
import pathlib
import subprocess

SCRIPT = (
    pathlib.Path(__file__).resolve().parents[1]
    / "scripts"
    / "register_telegram_webhook.mjs"
)


def _run(env, *args):
    base = {"PATH": os.environ.get("PATH", "")}
    base.update(env)
    return subprocess.run(
        ["node", str(SCRIPT), *args], env=base, capture_output=True, text=True
    )


def test_no_token_is_refused_before_any_network_call():
    done = _run({}, "https://example.test/v1/telegram/webhook")
    assert done.returncode == 2
    assert "TELEGRAM_BOT_TOKEN" in done.stderr


def test_a_secret_telegram_would_refuse_is_caught_here():
    done = _run(
        {"TELEGRAM_BOT_TOKEN": "123:abc", "TELEGRAM_WEBHOOK_SECRET": "bad secret!"},
        "https://example.test/v1/telegram/webhook",
    )
    assert done.returncode == 2
    assert "secret_token" in done.stderr


def test_a_url_that_still_carries_the_secret_is_refused():
    done = _run(
        {"TELEGRAM_BOT_TOKEN": "123:abc", "TELEGRAM_WEBHOOK_SECRET": "s3cret"},
        "https://example.test/v1/telegram/webhook/s3cret",
    )
    assert done.returncode == 2
    assert "header" in done.stderr
