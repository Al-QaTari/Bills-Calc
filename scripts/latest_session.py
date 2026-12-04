"""Print the newest session date stored in the repo SQLite copy.

Used for the auto-commit message, so the history says which auction the run
actually wrote. The column holds DD/MM/YYYY text, so the newest value is the
parsed maximum, never a text maximum ('31/08/2026' sorts above '29/11/2026').
"""

from __future__ import annotations

import datetime as dt
import sqlite3
import sys
from pathlib import Path

DB = Path(__file__).resolve().parents[1] / "data" / "cbe_historical_data.db"


def latest_session(db: Path = DB) -> str:
    if not db.exists():
        return "unknown"
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        try:
            rows = con.execute(
                "SELECT DISTINCT session_date FROM cbe_t_bills WHERE session_date IS NOT NULL"
            ).fetchall()
        finally:
            con.close()
    except sqlite3.Error:
        return "unknown"
    dates = []
    for (raw,) in rows:
        try:
            dates.append(dt.datetime.strptime(str(raw).strip(), "%d/%m/%Y").date())
        except ValueError:
            continue
    return max(dates).strftime("%d/%m/%Y") if dates else "unknown"


if __name__ == "__main__":
    print(latest_session())
    sys.exit(0)
