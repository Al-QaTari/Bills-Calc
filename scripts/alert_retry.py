"""Re-check unsent Telegram alerts without scraping.

The data-state gate skips the scrape job when the stored data already covers
the latest auction day. That skip must not swallow an alert whose send failed
on the run that wrote the data. This job re-reads the stored data, recomputes
the changes and sends only what Telegram has not accepted yet. It never
scrapes, so it cannot add data or duplicate a row.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parents[1]
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

import update_data  # noqa: E402


def main(env=None, adapter_factory=None) -> int:
    env = os.environ if env is None else env

    from constants import alerts_enabled

    if not alerts_enabled(env):
        print("alerts disabled")
        return 0
    if not (env.get("POSTGRES_URI") or "").strip():
        print("no POSTGRES_URI; nothing to check")
        return 0

    if adapter_factory is None:
        from postgres_manager import PostgresDBManager

        adapter_factory = PostgresDBManager

    try:
        adapter = adapter_factory()
    except Exception as exc:  # noqa: BLE001 - leave the alerts pending, do not crash
        print(
            f"could not open the database ({type(exc).__name__}); alerts stay pending"
        )
        return 0

    update_data._check_and_send_telegram_alerts_blocking(adapter)
    print(f"alerts: {update_data.ALERT_SUMMARY}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
