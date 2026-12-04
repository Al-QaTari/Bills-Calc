"""Dead-man's switch for the scheduled scrape.

GitHub can drop every scheduled run for a day or more, and nothing inside
GitHub can report a run that never happened. This pings an external check
(healthchecks.io or any URL that alerts when pings stop) once per run, so
silence itself becomes the alarm.

It never fails the job: a missing ping IS the signal, and failing the job here
would only hide the run that did happen. If the URL is not configured it says
so in the step summary every time, so the switch cannot be off by accident.
"""

from __future__ import annotations

import os
import time
import urllib.error
import urllib.request

TIMEOUT_S = 10
RETRIES = 2


def _summary(line: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if not path:
        return
    try:
        with open(path, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


def main(env=None, ping=None) -> int:
    env = os.environ if env is None else env
    url = (env.get("DEADMAN_URL") or "").strip().rstrip("/")

    if not url:
        _summary(
            "dead-man: **not configured** (add the `DEADMAN_URL` secret with a "
            "healthchecks.io ping URL; until then a total blackout is silent)"
        )
        print("dead-man: not configured")
        return 0

    status = (env.get("JOB_STATUS") or "success").strip().lower()
    if status not in ("success", "skipped"):
        url = url + "/fail"

    ping = ping or _ping
    last_error = None
    for attempt in range(RETRIES + 1):
        try:
            ping(url)
            _summary("dead-man: pinged")
            print("dead-man: pinged")
            return 0
        except Exception as exc:  # noqa: BLE001 - never fail the job
            last_error = exc
            if attempt < RETRIES:
                time.sleep(2)
    _summary(f"dead-man: ping failed ({type(last_error).__name__}); check the service")
    print(f"dead-man: ping failed ({last_error})")
    return 0


def _ping(url: str) -> None:
    request = urllib.request.Request(
        url, headers={"User-Agent": "BillsCalcHeartbeat/1.0"}
    )
    with urllib.request.urlopen(request, timeout=TIMEOUT_S) as response:
        status = getattr(response, "status", 200)
        if status >= 400:
            raise RuntimeError(f"the check answered {status}")


if __name__ == "__main__":
    raise SystemExit(main())
