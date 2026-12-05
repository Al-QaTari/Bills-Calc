"""Data-state gate for scheduled_scrape.yml.

The scheduled workflow used to decide whether to scrape by comparing the Cairo
clock with a single accepted hour. GitHub's scheduler is neither punctual nor
reliable, so a delayed run silently skipped and a dropped run meant nothing ran
at all. This gate asks a different question: is the stored data behind the last
auction day we know about?

It prints ``run=true`` or ``run=false`` on stdout (redirected into
``$GITHUB_OUTPUT``) and a human-readable reason into ``$GITHUB_STEP_SUMMARY``.

Every uncertainty resolves to ``run=true``: a scrape is idempotent (the update
script refuses duplicate sessions and the Telegram alerts are hashed), while a
wrong skip is silent data loss.
"""

from __future__ import annotations

import datetime as dt
import os
import re
import sys
import urllib.request
from typing import Callable, Optional, Tuple
from zoneinfo import ZoneInfo

CAIRO = ZoneInfo("Africa/Cairo")

# Sunday and Thursday: the two CBE auction days. Python weekday(): Monday = 0.
AUCTION_WEEKDAYS = (6, 3)

# A session dated today only counts once the auction window has opened.
WINDOW_START_HOUR = 16

# A holiday can move an auction by one day. Anything inside this tolerance is
# treated as "current"; anything outside it is treated as "missing".
TOLERANCE_DAYS = 1

# One row, indexed by the primary key (tenor, session_date). 279 rows today.
LATEST_SESSION_SQL = "SELECT max(to_date(session_date, 'DD/MM/YYYY')) FROM cbe_t_bills"

# The same public page the scraper opens, fetched without a browser. The CBE
# does not always publish on Sunday or Thursday: it has moved an auction before.
# The calendar rule alone would then answer "nothing due" and stay silent until
# the next Sunday, so the gate also asks the page itself.
CBE_URL = "https://www.cbe.org.eg/ar/auctions/egp-t-bills"
SESSION_LABEL = "تاريخ الجلسة"
ISSUE_LABEL = "تاريخ الإصدار"
PROBE_TIMEOUT_S = 10
# The site's WAF rejects a bare client with "Request Rejected" and a 200, so the
# probe sends the headers a browser sends. If it is still rejected the probe
# returns None and the calendar rule decides.
PROBE_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "ar,en-US;q=0.9,en;q=0.8",
    "Accept-Encoding": "identity",
    "Connection": "close",
}
REJECTED_MARKER = "Request Rejected"

# How much markup after the label can still belong to the same table row.
PROBE_WINDOW = 2000


def expected_latest(now: dt.datetime) -> Optional[dt.date]:
    """The most recent auction day whose result should already be stored."""
    for back in range(8):
        day = now.date() - dt.timedelta(days=back)
        if day.weekday() in AUCTION_WEEKDAYS:
            if back == 0 and now.hour < WINDOW_START_HOUR:
                continue
            return day
    return None


def decide(
    now: dt.datetime,
    stored: Optional[dt.date],
    expected: Optional[dt.date] = None,
) -> Tuple[bool, str]:
    """Return (should_scrape, reason). Never raises."""
    if expected is None:
        expected = expected_latest(now)
    if expected is None:
        return True, "no auction day in the last week; scraping to be safe"
    if stored is None:
        return True, "no stored session date; scraping"
    if stored > expected + dt.timedelta(days=TOLERANCE_DAYS):
        return True, (
            f"stored {stored} is ahead of the expected auction day {expected}; "
            "re-scraping to reconcile"
        )
    if stored < expected - dt.timedelta(days=TOLERANCE_DAYS):
        return (
            True,
            f"stored {stored} is behind the expected auction day {expected}; scraping",
        )
    return False, f"stored {stored} already covers the expected auction day {expected}"


def parse_latest_session_date(html: str) -> Optional[dt.date]:
    """Newest session date in the page's results table, or None.

    The page carries several dates: the session row, the issue row (a week
    ahead), maturities. Only the cells that follow the "تاريخ الجلسة" label up
    to the next label count.
    """
    if not html:
        return None
    best: Optional[dt.date] = None
    for match in re.finditer(SESSION_LABEL, html):
        chunk = html[match.end() : match.end() + PROBE_WINDOW]
        cut = chunk.find(ISSUE_LABEL)
        if cut != -1:
            chunk = chunk[:cut]
        for day, month, year in re.findall(r"(\d{2})/(\d{2})/(\d{4})", chunk):
            try:
                found = dt.date(int(year), int(month), int(day))
            except ValueError:
                continue
            if best is None or found > best:
                best = found
    return best


def fetch_page(url: str = CBE_URL, timeout_s: int = PROBE_TIMEOUT_S) -> str:
    """One plain GET of the auction page. No browser, no session, no writes."""
    request = urllib.request.Request(url, headers=PROBE_HEADERS)
    with urllib.request.urlopen(request, timeout=timeout_s) as response:
        status = getattr(response, "status", 200)
        if status != 200:
            raise RuntimeError(f"the page answered {status}")
        body = response.read().decode("utf-8", "replace")
    if REJECTED_MARKER in body:
        raise RuntimeError("the site rejected the request")
    return body


def probe_site_latest(fetch: Optional[Callable[[], str]] = None) -> Optional[dt.date]:
    """The newest session date the site publishes, or None on any failure."""
    fetch = fetch or fetch_page
    try:
        return parse_latest_session_date(fetch())
    except Exception:  # noqa: BLE001 - the probe never decides by failing
        return None


def read_stored_latest(uri: str, timeout_s: int = 10) -> Optional[dt.date]:
    """Read the newest session date from Postgres. Raises on any failure."""
    import psycopg2  # imported here so a missing driver fails open in main()

    conn = psycopg2.connect(uri, connect_timeout=timeout_s)
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SET statement_timeout = %s", (int(timeout_s) * 1000,))
            cur.execute(LATEST_SESSION_SQL)
            row = cur.fetchone()
            return row[0] if row else None
    finally:
        conn.close()


def emit(
    run: bool, reason: str, stream=None, summary_path: Optional[str] = None
) -> None:
    """Write the machine answer to stdout and the reason to the step summary."""
    stream = stream if stream is not None else sys.stdout
    stream.write("run=%s\n" % ("true" if run else "false"))
    stream.flush()
    line = "gate: %s -> %s\n" % (reason, "scrape" if run else "skip")
    if summary_path is None:
        summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        try:
            with open(summary_path, "a", encoding="utf-8") as handle:
                handle.write(line)
        except OSError:
            pass
    sys.stderr.write(line)


def main(
    env=None, stream=None, summary_path: Optional[str] = None, probe=None, now=None
) -> int:
    env = os.environ if env is None else env

    event = env.get("EVENT", "schedule")
    # A dispatch from an external scheduler sends gated=true and goes through the
    # same data check as a schedule tick. A person pressing "Run workflow" does not
    # send it, so a manual run still always scrapes.
    gated_dispatch = (
        event == "workflow_dispatch"
        and (env.get("GATED") or "").strip().lower() == "true"
    )
    if event != "schedule" and not gated_dispatch:
        emit(True, "manual run: always scrape", stream, summary_path)
        return 0

    uri = (env.get("POSTGRES_URI") or "").strip()
    if not uri:
        emit(
            True,
            "POSTGRES_URI is not set; cannot read state, scraping",
            stream,
            summary_path,
        )
        return 0

    try:
        timeout_s = int(env.get("GATE_DB_TIMEOUT", "10"))
    except (TypeError, ValueError):
        timeout_s = 10

    try:
        stored = read_stored_latest(uri, timeout_s)
    except Exception as exc:  # noqa: BLE001 - any read failure must fail open
        emit(
            True,
            f"could not read the database ({type(exc).__name__}); scraping",
            stream,
            summary_path,
        )
        return 0

    now = now or dt.datetime.now(CAIRO)
    run, reason = decide(now, stored)

    # The calendar can only be wrong in one direction that matters: the CBE
    # publishes on a day it usually does not, and the gate stays quiet until
    # the next Sunday. So when the calendar says "nothing due", ask the page.
    # The probe can only ever add a scrape, never remove one.
    if not run:
        site = probe_site_latest(probe)
        if site is None:
            reason += " (site probe unavailable; calendar only)"
        elif site > stored:
            run = True
            reason = f"the site publishes {site}, stored is {stored}; scraping"

    emit(run, reason, stream, summary_path)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
