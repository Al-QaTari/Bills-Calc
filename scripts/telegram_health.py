"""Make the alerting configuration visible, and fail loudly when it is broken.

Two silent failures this closes:

* `ALERTS_ENABLED=false` or a threshold that no real change can cross. The run
  keeps succeeding and no message is ever sent. Now every run prints the
  effective setting into its summary and warns when alerts are off.
* A rejected bot token or a chat the bot cannot reach. The old code retried the
  send on every run forever and told nobody. Now the credentials are checked
  before the send, and a rejection fails the job so GitHub reports it.

A network failure talking to Telegram is NOT a broken credential: it warns and
lets the send be retried, because the send path already reports its own result.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

API = "https://api.telegram.org"
TIMEOUT_S = 15


def _summary(line: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


def alerts_enabled(env) -> bool:
    """مطابق لـ constants.alerts_enabled: غياب المتغير = مفعّل، وقيمة فاضية = معطّل.

    القيمة الفاضية بتحصل فعلاً: الـ workflow بيمرّر `${{ secrets.ALERTS_ENABLED }}`،
    ولو السر مش موجود جيت هب بيحط نص فاضي. قبل كده الدالة دي كانت بتقراها "true"
    وupdate_data وalert_retry بيقروها "false"، فالتشغيلة كانت تطبع enabled=True
    وهي مش بتبعت أي تنبيه (مراجعة 2026-12-09).
    """
    raw = env.get("ALERTS_ENABLED")
    if raw is None:
        return True
    return str(raw).strip().lower() == "true"


def _alerts_enabled_detail(env) -> str:
    """وصف قصير للقيمة الفعلية، عشان السبب يبان في الملخص بدل ما يفضل صامت."""
    raw = env.get("ALERTS_ENABLED")
    if raw is None:
        return "not set"
    return "empty" if not str(raw).strip() else repr(str(raw))


def parse_threshold(env):
    raw = (env.get("ALERTS_THRESHOLD") or "0.5").strip()
    try:
        return float(raw), None
    except ValueError:
        return 0.5, raw


def _call(method: str, token: str, params: dict, opener=None):
    opener = opener or urllib.request.urlopen
    url = f"{API}/bot{token}/{method}"
    data = urllib.parse.urlencode(params).encode()
    request = urllib.request.Request(
        url, data=data, headers={"User-Agent": "BillsCalcHealth/1.0"}
    )
    with opener(request, timeout=TIMEOUT_S) as response:
        body = json.loads(response.read().decode("utf-8", "replace"))
    return body


def main(env=None, opener=None, config_only=None) -> int:
    env = os.environ if env is None else env
    if config_only is None:
        config_only = "--config-only" in sys.argv[1:]

    enabled = alerts_enabled(env)
    threshold, bad_raw = parse_threshold(env)

    _summary(f"alerts: enabled={enabled}, threshold={threshold:g}%")
    print(f"alerts: enabled={enabled}, threshold={threshold:g}%")

    if bad_raw is not None:
        _summary(f"alerts: **threshold {bad_raw!r} is not a number**; using 0.5")
        print(f"::warning::ALERTS_THRESHOLD={bad_raw!r} is not a number; using 0.5")
    if not enabled:
        detail = _alerts_enabled_detail(env)
        _summary(
            f"alerts: **disabled** by ALERTS_ENABLED ({detail}); no Telegram message will be sent"
        )
        print(f"::warning::alerts are disabled (ALERTS_ENABLED is {detail}, not true)")

    if config_only or not enabled:
        return 0

    token = (env.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat = (env.get("TELEGRAM_CHAT_ID") or "").strip()
    if not token or not chat:
        print(
            "::error::TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is empty; alerts cannot be sent"
        )
        return 1

    for method, params, label in (
        ("getMe", {}, "bot token"),
        ("getChat", {"chat_id": chat}, "chat id"),
    ):
        try:
            body = _call(method, token, params, opener)
        except urllib.error.HTTPError as exc:
            detail = _describe(exc)
            print(f"::error::Telegram rejected the {label}: {detail}")
            _summary(f"alerts: **Telegram rejected the {label}** ({detail})")
            return 1
        except (
            Exception
        ) as exc:  # noqa: BLE001 - a transient network error is not a bad token
            print(
                f"::warning::could not reach Telegram to check the {label} ({type(exc).__name__})"
            )
            return 0
        if not body.get("ok"):
            detail = body.get("description") or "not ok"
            print(f"::error::Telegram rejected the {label}: {detail}")
            _summary(f"alerts: **Telegram rejected the {label}** ({detail})")
            return 1

    _summary("alerts: Telegram credentials accepted")
    print("alerts: Telegram credentials accepted")
    return 0


def _describe(exc: "urllib.error.HTTPError") -> str:
    try:
        body = json.loads(exc.read().decode("utf-8", "replace"))
        return f"HTTP {exc.code}: {body.get('description') or body}"
    except Exception:  # noqa: BLE001
        return f"HTTP {exc.code}"


if __name__ == "__main__":
    raise SystemExit(main())
