"""صيانة مساحة قاعدة Neon. بتتشغّل يدويًا بس (مش من أي workflow). الافتراضي dry-run: مفيش تغيير.

  python scripts/db_maintenance.py vacuum-ledger [--apply --i-have-a-backup]
  python scripts/db_maintenance.py archive-alerts [--older-than-days 365] [--archive-file F.csv] [--apply --i-have-a-backup]

- vacuum-ledger: VACUUM FULL على tbill_purchases بس (بيرجّع المساحة اللي سابها التعديل). مفيش صف بيتغير أو بيتمسح:
  بيقارن عدد الصفوف وبصمة كل الصفوف قبل وبعد.
- archive-alerts: بيحفظ sent_alerts الأقدم من سنة في ملف CSV وبعدين يمسحها. بيمسح من sent_alerts بس.
  tbill_purchases وcbe_t_bills مابيتلمسوش.
الاتصال: POSTGRES_URI (الرابط المباشر من غير -pooler). مفيش رابط ولا باسورد بيتطبعوا.
"""

import argparse
import csv
import os
import sys
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import text

# الملف بيتشغّل من جذر الريبو (python scripts/db_maintenance.py)، فجذر الريبو مش
# على sys.path: بنضيفه عشان نستخدم نفس تحويل الرابط اللي التطبيق بيستخدم.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import db_access  # noqa: E402

LEDGER = "tbill_purchases"


def make_engine(uri: str = ""):
    uri = uri or os.environ.get("POSTGRES_URI", "")
    if not uri:
        sys.exit("FAIL POSTGRES_URI is not set")
    if "-pooler" in uri.split("@")[-1].split("/")[0]:
        sys.exit("FAIL use the DIRECT url (no -pooler)")
    # One factory, one check (db_access.connect_engine): the maintenance scripts
    # used to build their own engine and never asked whether the connection was
    # protected.
    return db_access.connect_engine(
        uri, purpose="db_maintenance", connect_args={"connect_timeout": 10}
    )


def ledger_fingerprint(conn):
    return conn.execute(
        text(
            f"SELECT count(*), coalesce(md5(string_agg(x::text, '|' ORDER BY id)), '-') FROM {LEDGER} x"
        )
    ).fetchone()


def vacuum_ledger(engine, apply: bool, backup_ok: bool) -> int:
    with engine.connect() as c:
        size = c.execute(text(f"SELECT pg_total_relation_size('{LEDGER}')")).scalar()
        dead = c.execute(
            text("SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname = :t"),
            {"t": LEDGER},
        ).scalar()
        before = ledger_fingerprint(c)
    print(
        f"ledger: {before[0]} rows, table+indexes {size / 1024:.0f} KB, dead rows (estimate) {dead}"
    )
    if not apply:
        print(
            "DRY-RUN: nothing changed. Add --apply --i-have-a-backup to run VACUUM FULL."
        )
        return 0
    if not backup_ok:
        print(
            "FAIL --apply needs --i-have-a-backup (check the latest backup in bills-backups first)"
        )
        return 2
    with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as c:
        c.execute(
            text("SET lock_timeout = '10s'")
        )  # لو التطبيق ماسك الجدول: نفشل بسرعة بدل ما نعلّق
        c.execute(text("SET statement_timeout = '120s'"))
        c.execute(text(f"VACUUM FULL {LEDGER}"))
    with engine.connect() as c:
        after = ledger_fingerprint(c)
        size2 = c.execute(text(f"SELECT pg_total_relation_size('{LEDGER}')")).scalar()
    ok = tuple(before) == tuple(after)
    print(
        f"{'PASS' if ok else 'FAIL'} rows {before[0]} -> {after[0]}, checksum {'identical' if before[1] == after[1] else 'DIFFERENT'}"
    )
    print(f"size {size / 1024:.0f} KB -> {size2 / 1024:.0f} KB")
    return 0 if ok else 1


def archive_alerts(
    engine,
    days: int,
    archive_file: str,
    apply: bool,
    backup_ok: bool,
    now=None,
    shrink: bool = False,
) -> int:
    cutoff = ((now or datetime.now()) - timedelta(days=days)).isoformat()
    where = "sent_at LIKE '____-__-__%' AND sent_at < :c"  # صفوف بتاريخ مفهوم وأقدم من الحد بس
    with engine.connect() as c:
        total = c.execute(text("SELECT count(*) FROM sent_alerts")).scalar()
        old = c.execute(
            text(f"SELECT count(*) FROM sent_alerts WHERE {where}"), {"c": cutoff}
        ).scalar()
    print(
        f"sent_alerts: {total} rows, {old} older than {days} days (cutoff {cutoff[:10]})"
    )
    if not apply:
        print(
            "DRY-RUN: nothing changed. Add --apply --i-have-a-backup to archive and delete them."
        )
        return 0
    if not backup_ok:
        print("FAIL --apply needs --i-have-a-backup")
        return 2
    if old == 0:
        print("PASS nothing to archive")
        return 0
    if os.path.exists(archive_file):
        print("FAIL archive file already exists, choose another --archive-file")
        return 2
    n = 0
    try:
        with engine.begin() as c:  # معاملة واحدة: نحفظ الملف، نتأكد من العدد، وبعدين نمسح
            res = c.execute(
                text(
                    f"SELECT alert_hash, sent_at FROM sent_alerts WHERE {where} ORDER BY sent_at"
                ).execution_options(stream_results=True, max_row_buffer=5000),
                {"c": cutoff},
            )
            with open(archive_file, "x", newline="", encoding="utf-8") as f:
                w = csv.writer(f)
                w.writerow(["alert_hash", "sent_at"])
                for part in res.partitions(
                    5000
                ):  # على دفعات: مفيش تحميل كل الصفوف في الرام
                    w.writerows(part)
                    n += len(part)
            with open(archive_file, encoding="utf-8") as f:
                saved = sum(1 for _ in f) - 1
            if saved != n:
                raise RuntimeError("archive file row count mismatch, nothing deleted")
            dres = c.execute(
                text(f"DELETE FROM sent_alerts WHERE {where}"), {"c": cutoff}
            )
            if dres.rowcount != n:
                raise RuntimeError(
                    "delete count differs from archived rows, rolled back"
                )
    except Exception:
        if n and os.path.exists(archive_file):
            os.remove(archive_file)  # مفيش ملف ناقص يتساب لو الحذف اتلغى
        raise
    print(f"PASS archived {n} rows to {archive_file} and deleted them from sent_alerts")
    if shrink:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as c:
            before = c.execute(
                text("SELECT pg_total_relation_size('sent_alerts')")
            ).scalar()
            c.execute(text("SET lock_timeout = '10s'"))
            c.execute(text("SET statement_timeout = '300s'"))
            c.execute(text("VACUUM FULL sent_alerts"))
            after = c.execute(
                text("SELECT pg_total_relation_size('sent_alerts')")
            ).scalar()
            left = c.execute(text("SELECT count(*) FROM sent_alerts")).scalar()
        print(
            f"shrink: sent_alerts {before / 1048576:.1f} MB -> {after / 1048576:.1f} MB, {left} rows kept"
        )
    else:
        print(
            "NOTE: deleted rows free no space for Neon until VACUUM FULL. Re-run with --shrink to give the space back."
        )
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("vacuum-ledger", "archive-alerts"):
        p = sub.add_parser(name)
        p.add_argument("--apply", action="store_true")
        p.add_argument("--i-have-a-backup", action="store_true")
        if name == "archive-alerts":
            p.add_argument("--older-than-days", type=int, default=365)
            p.add_argument("--shrink", action="store_true")
            p.add_argument(
                "--archive-file",
                default=f"sent_alerts_archive_{datetime.now():%Y%m%d}.csv",
            )
    a = ap.parse_args(argv)
    eng = make_engine()
    try:
        if a.cmd == "vacuum-ledger":
            return vacuum_ledger(eng, a.apply, a.i_have_a_backup)
        return archive_alerts(
            eng,
            a.older_than_days,
            a.archive_file,
            a.apply,
            a.i_have_a_backup,
            shrink=a.shrink,
        )
    except Exception as e:  # noqa: BLE001  (من غير تفاصيل اتصال)
        print(
            f"FAIL {type(e).__name__}: nothing was changed or the change was rolled back"
        )
        return 1


if __name__ == "__main__":
    sys.exit(main())
