"""Keep the repo's SQLite copy equal to PostgreSQL, and shout when it is not.

ليه الملف ده موجود: التطبيق بيرجع لـ data/cbe_historical_data.db لو PostgreSQL
وقع أو POSTGRES_URI مش موجود (db_manager.get_db_manager)، يعني الملف لازم يساوي
اللي التطبيق بيعرضه، مش اللي البنك نشره.

قبل كده الملف كان بيتكتب من مسارين، والاتنين بيسيبوا فشل صامت:
1) الحفظ الثانوي في update_data.py، وكان بيشتغل بس لما الصف الجديد اتكتب في
   PostgreSQL في نفس التشغيلة؛ لو الصف موجود في PostgreSQL بالفعل (تكرار) بيتخطى
   الملف بالكامل. اتشال خلاص: update_data.py مابيكتبش الملف لما POSTGRES_URI
   يكون مضبوطًا، والملف ليه كاتب واحد هو السكربت ده.
2) الملء التاريخي من صفحة البنك، و بيرجع صفر في حالتين: مفيش حاجة تتضاف، أو
   الصفحة مش متاحة.
والخطوتين الاتنين في job البوابة بتتخطاه لما PostgreSQL يبقى محدّث، وده بالظبط
الوقت اللي الملف بيتأخر فيه. النتيجة: 11 يوم تأخير وكل التشغيلات خضرا.

القواعد اللي الملف ده بيمشي عليها:
- PostgreSQL هو المصدر الوحيد. الملف مبيتكتبش فيه أبدًا.
- إضافة بس: بنضيف الصفوف الناقصة، وبنملا تاريخ الإصدار الفاضي. مفيش حذف، ومفيش
  كتابة فوق قيمة موجودة.
- أي تعارض حقيقي (صف في الملف مش في PostgreSQL، عائد مختلف، تاريخ إصدار مختلف)
  بيوقف التنفيذ ويرجع بكود 2، والملف بيفضل زي ما هو بالبايت.
- لو مفيش تغيير مفيش كتابة خالص: نفس البايتات، ومفيش كوميت.
- الملف الجديد بيتبني في ملف مؤقت جانب الملف الأصلي، بيتحقق منه، وبعد كده
  os.replace. مفيش WAL: الملف الواحد لازم يحتوي كل حاجة، و *.db-wal و *.db-shm
  متجاهلين في git (سطر 53-54) فكتابة معلقة كانت هتضيع من الكوميت.

أكواد الخروج: 0 تمام (متزامن أو اتحدّث)، 1 PostgreSQL مش مقروء أو فاضي،
2 تعارض حقيقي، 3 بناء أو تحقق فشل.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import os
import sqlite3
import sys
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

PROJECT_DIR = Path(__file__).resolve().parents[1]
DEFAULT_DB_PATH = PROJECT_DIR / "data" / "cbe_historical_data.db"

TABLE = "cbe_t_bills"
# نفس العمود اللي backfill_history.ensure_issue_column بيضيفه (TEXT، NULL).
# مستخدم كمسار احتياطي لما المهاجرة نفسها مش متاحة (مثلًا في job المزامنة في
# جيت هب اللي بيشيك أوت السكربت لوحده)، وبنفس جملة الـIF NOT EXISTS فمكرر التنفيذ آمن.
ALTER_ISSUE_SQL = f'ALTER TABLE "{TABLE}" ADD COLUMN IF NOT EXISTS "issue_date" TEXT'
# نفس أعمدة الجدول اللي db_manager._init_db بينشئه، بنفس الترتيب.
SELECT_SQL = (
    'SELECT "tenor", "yield", "session_date", "scrape_date", "issue_date" '
    f'FROM "{TABLE}"'
)
CREATE_TABLE_SQL = f"""
    CREATE TABLE "{TABLE}" (
        "tenor" INTEGER NOT NULL,
        "yield" REAL NOT NULL,
        "session_date" TEXT NOT NULL,
        "scrape_date" DATETIME NOT NULL,
        "issue_date" TEXT,
        PRIMARY KEY ("tenor", "session_date")
    )
"""
CREATE_INDEX_SQL = (
    f'CREATE INDEX "idx_session_date" ON "{TABLE}" ('
    'SUBSTR("session_date", 7, 4), SUBSTR("session_date", 4, 2), '
    'SUBSTR("session_date", 1, 2))',
    f'CREATE INDEX "idx_date" ON "{TABLE}" ("scrape_date")',
    f'CREATE INDEX "idx_tenor" ON "{TABLE}" ("tenor")',
)
INSERT_SQL = (
    f'INSERT INTO "{TABLE}" ("tenor", "yield", "session_date", "scrape_date", '
    '"issue_date") VALUES (?, ?, ?, ?, ?)'
)

# نفس سماحية المقارنة اللي backfill_history بيستخدمها (سطر 60).
YIELD_TOLERANCE = 0.0005
DATE_FORMAT = "%d/%m/%Y"

EXIT_OK = 0
EXIT_SOURCE = 1
EXIT_DIVERGED = 2
EXIT_BUILD = 3

# تنبيه تليجرام: مرة واحدة في اليوم لكل نوع، بنفس آلية التطبيق
# (update_data.py:428-452 و 345-360): صف واحد ثابت في sent_alerts.
ALERT_KIND = "sqlite_sync"
ALERT_TEXT = (
    "⚠️ نسخة SQLite في المستودع مش متزامنة مع PostgreSQL.\n"
    "التطبيق شغال من PostgreSQL، والنسخة الاحتياطية بس هي اللي متأخرة.\n"
    "السبب: {reason}"
)


class SourceError(RuntimeError):
    """PostgreSQL مش مقروء، أو رجّع بيانات مش صالحة."""


@dataclass(frozen=True)
class BillRow:
    """صف واحد في جدول العوائد. نفس شكل الصف في القاعدتين."""

    tenor: int
    yield_pct: float
    session_date: str
    scrape_date: str
    issue_date: Optional[str] = None

    @property
    def key(self) -> Tuple[int, str]:
        return int(self.tenor), str(self.session_date)


@dataclass
class Plan:
    """الفرق بين PostgreSQL والملف، والقرار المبني عليه."""

    rows: List[BillRow] = field(default_factory=list)
    to_insert: List[BillRow] = field(default_factory=list)
    issue_fills: List[BillRow] = field(default_factory=list)
    kept_issue: List[BillRow] = field(default_factory=list)
    yield_conflicts: List[Tuple[BillRow, BillRow]] = field(default_factory=list)
    issue_conflicts: List[Tuple[BillRow, BillRow]] = field(default_factory=list)
    extra_in_file: List[BillRow] = field(default_factory=list)
    matching: int = 0

    @property
    def diverged(self) -> bool:
        return bool(self.yield_conflicts or self.issue_conflicts or self.extra_in_file)

    @property
    def needs_write(self) -> bool:
        return bool(self.to_insert or self.issue_fills)


# ---------------------------------------------------------------------------
# القراءة
# ---------------------------------------------------------------------------
def _clean_issue(value: Any) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _scrape_text(value: Any) -> str:
    """تاريخ الحفظ كنص ثابت.

    PostgreSQL بيرجع timestamptz كـdatetime، وتمثيله كنص بيعتمد على منطقة الخادم،
    فبنحوّله UTC بنفس الشكل اللي في الملف عشان الملف يطلع بنفس البايتات في أي بيئة.
    """
    if isinstance(value, dt.datetime):
        if value.tzinfo is not None:
            value = value.astimezone(dt.timezone.utc)
            return value.strftime("%Y-%m-%d %H:%M:%S+00:00")
        return value.strftime("%Y-%m-%d %H:%M:%S")
    return str(value)


def _as_row(values: Sequence[Any]) -> BillRow:
    tenor, yield_pct, session_date, scrape_date, issue_date = values
    return BillRow(
        tenor=int(tenor),
        yield_pct=float(yield_pct),
        session_date=str(session_date).strip(),
        scrape_date=_scrape_text(scrape_date),
        issue_date=_clean_issue(issue_date),
    )


PG_UNDEFINED_COLUMN = "42703"


def _is_undefined_column(exc: BaseException) -> bool:
    """خطأ PostgreSQL «العمود مش موجود» (42703)، سواء psycopg2 أو أي محرك تاني."""
    return (
        getattr(exc, "pgcode", None) == PG_UNDEFINED_COLUMN
        or type(exc).__name__ == "UndefinedColumn"
    )


def _app_ensure_issue_column(uri: str) -> None:
    """يضيف عمود issue_date بمهاجرة التطبيق نفسها (backfill_history)، مش DDL جديد هنا.

    القاعدة الجديدة (اللي لسه ما اتشغّلش عليها backfill_history) مفيهاش العمود،
    والمزامنة بتقراه. بدل ما نكرر الـDDL، بننادي المهاجرة الإضافية بتاعة التطبيق:
    بتتجاهل العمود لو موجود (idempotent) وبتضيفه لو ناقص.
    """
    from sqlalchemy import create_engine

    if str(PROJECT_DIR) not in sys.path:
        sys.path.insert(0, str(PROJECT_DIR))
    import backfill_history
    import db_access

    engine = create_engine(db_access.psycopg2_url(uri))
    try:
        backfill_history.ensure_issue_column(engine, "postgres")
    finally:
        engine.dispose()


def ensure_issue_column(
    uri: str,
    cursor: Any = None,
    migrate: Optional[Callable[[str], None]] = None,
) -> None:
    """يضمن وجود عمود issue_date قبل القراءة. الفشل بيرفع SourceError برسالة واضحة.

    المحاولة الأولى: مهاجرة التطبيق نفسها (backfill_history) عشان مفيش DDL مكرر.
    المحاولة التانية: نفس جملة الـALTER على الاتصال المفتوح أصلًا. السبب إن وظيفة
    المزامنة في جيت هب بتشيك أوت السكربت والملف بس وبتثبت psycopg2 لوحده، فمفيش
    sqlalchemy ولا backfill_history ولا pandas/pytz اللي بيسحبها معاه؛ من غير
    المسار التاني العمود ماكنش هيتضاف في الـrunner أبدًا (ModuleNotFoundError).
    """
    if migrate is None:
        migrate = _app_ensure_issue_column
    try:
        migrate(uri)
        return
    except Exception as app_exc:  # noqa: BLE001
        first_error = app_exc
    if cursor is not None:
        try:
            cursor.execute(ALTER_ISSUE_SQL)
            return
        except Exception as exc:  # noqa: BLE001
            raise SourceError(
                "عمود issue_date مش موجود في جدول العوائد ومقدرناش نضيفه "
                f"({type(exc).__name__}). المزامنة محتاجة العمود ده: شغّل "
                "backfill_history.py مرة، أو امنح مستخدم القاعدة صلاحية ALTER على "
                "الجدول. الملف لم يتغير."
            ) from exc
    raise SourceError(
        "عمود issue_date مش موجود في جدول العوائد ومقدرناش نضيفه "
        f"({type(first_error).__name__}). المزامنة محتاجة العمود ده: شغّل "
        "backfill_history.py مرة، أو امنح مستخدم القاعدة صلاحية ALTER على "
        "الجدول. الملف لم يتغير."
    ) from first_error


def read_postgres(
    uri: str,
    timeout_s: int = 15,
    connect: Optional[Callable[..., Any]] = None,
    migrate: Optional[Callable[[str], None]] = None,
) -> List[BillRow]:
    """كل صفوف جدول العوائد من PostgreSQL. أي فشل بيرفع SourceError."""
    if not uri:
        raise SourceError("POSTGRES_URI مش موجود")
    if connect is None:
        import psycopg2  # مستورد هنا عشان الملف يفضل قابل للقراءة بدون المتصفح

        connect = psycopg2.connect
    try:
        conn = connect(uri, connect_timeout=timeout_s)
    except Exception as exc:  # noqa: BLE001
        raise SourceError(f"تعذر الاتصال بـ PostgreSQL ({type(exc).__name__})") from exc
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SET statement_timeout = %s", (int(timeout_s) * 1000,))
            try:
                cur.execute(SELECT_SQL)
                raw = cur.fetchall()
            except Exception as exc:  # noqa: BLE001
                if not _is_undefined_column(exc):
                    raise
                # قاعدة جديدة لم يُشغَّل عليها backfill_history: نضيف العمود
                # بمهاجرة التطبيق نفسها، وبعدين نقرا تاني على نفس الاتصال.
                ensure_issue_column(uri, cursor=cur, migrate=migrate)
                cur.execute(SELECT_SQL)
                raw = cur.fetchall()
    except SourceError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise SourceError(f"تعذر قراءة الجدول ({type(exc).__name__})") from exc
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
    try:
        return [_as_row(values) for values in raw]
    except (TypeError, ValueError) as exc:
        raise SourceError(f"صف غير صالح في PostgreSQL ({type(exc).__name__})") from exc


def read_sqlite(path: Path) -> List[BillRow]:
    """كل صفوف الملف. ملف مش موجود = قائمة فاضية. الجدول مش موجود = SourceError.

    immutable=1: بنقرا الملف زي ما هو في الشجرة، من غير ما SQLite ينشئ
    -wal/-shm جانبه. لو فيه -wal قديم متبقي من كتابة اتقطعت، مش بنقراه: اللي
    بيهمنا هو اللي في الملف نفسه، وPostgreSQL هو اللي بيحكم في الآخر.
    """
    path = Path(path)
    if not path.exists():
        return []
    con = sqlite3.connect(f"file:{path}?mode=ro&immutable=1", uri=True)
    try:
        tables = {
            row[0]
            for row in con.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        if TABLE not in tables:
            raise SourceError(f"الملف موجود لكن مفيش جدول {TABLE}")
        columns = {row[1] for row in con.execute(f'PRAGMA table_info("{TABLE}")')}
        issue_expr = '"issue_date"' if "issue_date" in columns else "NULL"
        sql = (
            f'SELECT "tenor", "yield", "session_date", "scrape_date", {issue_expr} '
            f'FROM "{TABLE}"'
        )
        return [_as_row(values) for values in con.execute(sql)]
    except sqlite3.Error as exc:
        raise SourceError(f"تعذر قراءة الملف ({type(exc).__name__})") from exc
    finally:
        con.close()


# ---------------------------------------------------------------------------
# المقارنة
# ---------------------------------------------------------------------------
def _parse_session(value: str) -> Optional[dt.date]:
    try:
        return dt.datetime.strptime(str(value).strip(), DATE_FORMAT).date()
    except ValueError:
        return None


def sort_key(row: BillRow) -> Tuple[dt.date, int, str]:
    """ترتيب ثابت للصفوف: التاريخ الحقيقي للجلسة وبعده الأجل."""
    parsed = _parse_session(row.session_date) or dt.date.max
    return parsed, int(row.tenor), row.session_date


def plan_sync(pg_rows: Iterable[BillRow], file_rows: Iterable[BillRow]) -> Plan:
    """قارن PostgreSQL بالملف. PostgreSQL هو الحكم في كل حاجة.

    تاريخ الإصدار: PostgreSQL بيملا الفاضي، والقيمة الموجودة في الملف بتفضل لو
    PostgreSQL ماعندهوش (عشان مبنمسحش معلومة موجودة).
    """
    pg_by_key = {row.key: row for row in pg_rows}
    file_by_key = {row.key: row for row in file_rows}
    plan = Plan()

    for key in sorted(pg_by_key):
        pg_row = pg_by_key[key]
        file_row = file_by_key.get(key)
        if file_row is None:
            plan.to_insert.append(pg_row)
            plan.rows.append(pg_row)
            continue
        if abs(pg_row.yield_pct - file_row.yield_pct) > YIELD_TOLERANCE:
            plan.yield_conflicts.append((pg_row, file_row))
        elif pg_row.yield_pct == file_row.yield_pct:
            plan.matching += 1
        else:
            # فرق جوه السماحية (PostgreSQL عموده REAL بدقة أقل من الملف):
            # بنسيب قيمة الملف زي ما هي، مفيش كتابة فوق قيمة موجودة.
            plan.matching += 1
        if pg_row.issue_date and file_row.issue_date:
            if pg_row.issue_date != file_row.issue_date:
                plan.issue_conflicts.append((pg_row, file_row))
            issue = pg_row.issue_date
        elif pg_row.issue_date:
            plan.issue_fills.append(pg_row)
            issue = pg_row.issue_date
        elif file_row.issue_date:
            plan.kept_issue.append(file_row)
            issue = file_row.issue_date
        else:
            issue = None
        plan.rows.append(
            BillRow(
                tenor=pg_row.tenor,
                yield_pct=file_row.yield_pct,
                session_date=pg_row.session_date,
                scrape_date=pg_row.scrape_date,
                issue_date=issue,
            )
        )

    for key in sorted(file_by_key):
        if key not in pg_by_key:
            plan.extra_in_file.append(file_by_key[key])

    plan.rows.sort(key=sort_key)
    plan.to_insert.sort(key=sort_key)
    plan.issue_fills.sort(key=sort_key)
    return plan


def newest_session(rows: Iterable[BillRow]) -> str:
    dates = [d for d in (_parse_session(r.session_date) for r in rows) if d]
    return max(dates).strftime(DATE_FORMAT) if dates else "unknown"


def count_sessions(rows: Iterable[BillRow]) -> int:
    return len({str(r.session_date) for r in rows})


# ---------------------------------------------------------------------------
# البناء والتحقق
# ---------------------------------------------------------------------------
def build_database(rows: Sequence[BillRow], path: Path) -> None:
    """ابني ملف SQLite جديد من الصفوف. الملف لازم يكون مش موجود."""
    path = Path(path)
    if path.exists():
        path.unlink()
    con = sqlite3.connect(str(path))
    try:
        con.execute(CREATE_TABLE_SQL)
        for statement in CREATE_INDEX_SQL:
            con.execute(statement)
        con.executemany(
            INSERT_SQL,
            [
                (
                    int(row.tenor),
                    # بيانات البنك بثلاث خانات عشرية، وعمود PostgreSQL نوعه REAL
                    # بدقة أقل، فالتقريب بيرجّع القيمة المكتوبة أصلًا في الملف.
                    round(float(row.yield_pct), 3),
                    str(row.session_date),
                    str(row.scrape_date),
                    row.issue_date,
                )
                for row in sorted(rows, key=sort_key)
            ],
        )
        con.commit()
        con.execute("VACUUM")
        result = con.execute("PRAGMA integrity_check").fetchone()
        if not result or str(result[0]).lower() != "ok":
            raise sqlite3.DatabaseError(
                f"integrity_check: {result[0] if result else ''}"
            )
    finally:
        con.close()


def verify_database(path: Path, expected: Sequence[BillRow]) -> List[str]:
    """قارن الملف اللي اتبنى بالصفوف المتوقعة. بترجع قائمة مشاكل (فاضية = تمام)."""
    problems: List[str] = []
    path = Path(path)
    if not path.exists():
        return [f"الملف مش موجود: {path}"]
    for sidecar in (f"{path}-wal", f"{path}-shm"):
        if os.path.exists(sidecar):
            problems.append(f"فيه ملف جانب: {Path(sidecar).name}")
    try:
        actual = read_sqlite(path)
    except SourceError as exc:
        return problems + [str(exc)]

    expected_by_key = {row.key: row for row in expected}
    actual_by_key = {row.key: row for row in actual}
    if len(expected_by_key) != len(expected):
        problems.append("الصفوف المتوقعة فيها تكرار في المفتاح")
    if len(actual) != len(expected):
        problems.append(f"عدد الصفوف: متوقع {len(expected)} وموجود {len(actual)}")

    missing = sorted(set(expected_by_key) - set(actual_by_key))
    extra = sorted(set(actual_by_key) - set(expected_by_key))
    if missing:
        problems.append(f"صفوف ناقصة: {_fmt_keys(missing)}")
    if extra:
        problems.append(f"صفوف زيادة: {_fmt_keys(extra)}")

    bad_yield = [
        key
        for key in sorted(set(expected_by_key) & set(actual_by_key))
        if abs(expected_by_key[key].yield_pct - actual_by_key[key].yield_pct)
        > YIELD_TOLERANCE
    ]
    if bad_yield:
        problems.append(f"عائد مختلف: {_fmt_keys(bad_yield)}")

    bad_issue = [
        key
        for key in sorted(set(expected_by_key) & set(actual_by_key))
        if (expected_by_key[key].issue_date or None)
        != (actual_by_key[key].issue_date or None)
    ]
    if bad_issue:
        problems.append(f"تاريخ إصدار مختلف: {_fmt_keys(bad_issue)}")

    expected_sessions = _session_counts(expected)
    actual_sessions = _session_counts(actual)
    for session in sorted(set(expected_sessions) | set(actual_sessions)):
        if expected_sessions.get(session) != actual_sessions.get(session):
            problems.append(
                f"جلسة {session}: متوقع {expected_sessions.get(session, 0)} صف "
                f"وموجود {actual_sessions.get(session, 0)}"
            )
    return problems


def _session_counts(rows: Iterable[BillRow]) -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for row in rows:
        counts[str(row.session_date)] = counts.get(str(row.session_date), 0) + 1
    return counts


def _fmt_keys(keys: Sequence[Tuple[int, str]], limit: int = 5) -> str:
    shown = [f"{tenor}/{session}" for tenor, session in keys[:limit]]
    rest = len(keys) - len(shown)
    return "، ".join(shown) + (f" و{rest} غيرها" if rest > 0 else "")


# ---------------------------------------------------------------------------
# التشغيل
# ---------------------------------------------------------------------------
@dataclass
class SyncResult:
    code: int
    changed: bool
    reason: str = ""
    rows: int = 0
    sessions: int = 0
    newest: str = "unknown"


def _fail(code: int, reason: str) -> SyncResult:
    return SyncResult(code=code, changed=False, reason=reason)


def sync(
    db_path: Path,
    uri: str,
    connect: Optional[Callable[..., Any]] = None,
    dry_run: bool = False,
    migrate: Optional[Callable[[str], None]] = None,
) -> SyncResult:
    """قارن وحدّث. مبيرفعش استثناء: كل النتائج بترجع في SyncResult."""
    db_path = Path(db_path)
    try:
        pg_rows = read_postgres(uri, connect=connect, migrate=migrate)
    except SourceError as exc:
        return _fail(EXIT_SOURCE, str(exc))
    if not pg_rows:
        # صفر صف مش "الملف المفروض يبقى فاضي": ده URI غلط أو جدول فاضي.
        return _fail(EXIT_SOURCE, "PostgreSQL رجّع صفر صف في جدول العوائد")
    try:
        file_rows = read_sqlite(db_path)
    except SourceError as exc:
        return _fail(EXIT_BUILD, str(exc))

    plan = plan_sync(pg_rows, file_rows)
    summary = (
        f"PostgreSQL: {len(pg_rows)} صف / {count_sessions(pg_rows)} جلسة "
        f"(أحدث {newest_session(pg_rows)}) | الملف: {len(file_rows)} صف / "
        f"{count_sessions(file_rows)} جلسة (أحدث {newest_session(file_rows)})"
    )
    print(summary)

    if plan.diverged:
        return _fail(EXIT_DIVERGED, _divergence_report(plan))
    if not plan.needs_write:
        print(f"متزامن: مفيش أي تغيير ({plan.matching} صف متطابق).")
        return SyncResult(
            code=EXIT_OK,
            changed=False,
            reason="in sync",
            rows=len(file_rows),
            sessions=count_sessions(file_rows),
            newest=newest_session(file_rows),
        )

    print(
        f"محتاج تحديث: {len(plan.to_insert)} صف جديد، "
        f"{len(plan.issue_fills)} تاريخ إصدار يتملي، "
        f"{len(plan.kept_issue)} تاريخ إصدار بيفضل من الملف."
    )
    if dry_run:
        print("تجربة فقط (--dry-run): لم يتم كتابة أي حاجة.")
        return SyncResult(
            code=EXIT_OK,
            changed=False,
            reason="dry run",
            rows=len(file_rows),
            sessions=count_sessions(file_rows),
            newest=newest_session(file_rows),
        )

    temp_path = db_path.with_name(f".{db_path.name}.new")
    try:
        try:
            build_database(plan.rows, temp_path)
        except (sqlite3.Error, OSError) as exc:
            return _fail(EXIT_BUILD, f"تعذر بناء الملف ({type(exc).__name__}: {exc})")
        problems = verify_database(temp_path, plan.rows)
        if problems:
            return _fail(EXIT_BUILD, "الملف المبني مش مطابق: " + "؛ ".join(problems))
        try:
            os.replace(temp_path, db_path)
        except OSError as exc:
            return _fail(EXIT_BUILD, f"تعذر استبدال الملف ({type(exc).__name__})")
    finally:
        if temp_path.exists():
            try:
                temp_path.unlink()
            except OSError:
                pass
    _drop_stale_sidecars(db_path)

    problems = verify_database(db_path, plan.rows)
    if problems:
        return _fail(EXIT_BUILD, "الملف بعد الاستبدال مش مطابق: " + "؛ ".join(problems))
    print(
        f"اتحدّث: {len(plan.rows)} صف / {count_sessions(plan.rows)} جلسة "
        f"(أحدث {newest_session(plan.rows)})."
    )
    return SyncResult(
        code=EXIT_OK,
        changed=True,
        reason="updated",
        rows=len(plan.rows),
        sessions=count_sessions(plan.rows),
        newest=newest_session(plan.rows),
    )


def _drop_stale_sidecars(path: Path) -> None:
    """امسح -wal/-shm قديم جانب الملف بعد الاستبدال.

    الملف الجديد مبني بالكامل ومفيهوش حاجة في الـWAL، فأي ملف جانب قديم بقى
    بتاع نسخة تانية. لو سبناه، التحقق هيشوفه ويعتبر الملف ناقص.
    """
    for suffix in ("-wal", "-shm"):
        sidecar = Path(f"{path}{suffix}")
        if sidecar.exists():
            try:
                sidecar.unlink()
            except OSError:
                pass


def _divergence_report(plan: Plan) -> str:
    parts = []
    if plan.extra_in_file:
        parts.append(
            f"صفوف في الملف مش في PostgreSQL: {_fmt_keys([r.key for r in plan.extra_in_file])}"
        )
    if plan.yield_conflicts:
        shown = [
            f"{pg.tenor}/{pg.session_date}: PostgreSQL {pg.yield_pct}% "
            f"والملف {file_row.yield_pct}%"
            for pg, file_row in plan.yield_conflicts[:5]
        ]
        parts.append("عائد مختلف (" + "، ".join(shown) + ")")
    if plan.issue_conflicts:
        shown = [
            f"{pg.tenor}/{pg.session_date}: PostgreSQL {pg.issue_date} "
            f"والملف {file_row.issue_date}"
            for pg, file_row in plan.issue_conflicts[:5]
        ]
        parts.append("تاريخ إصدار مختلف (" + "، ".join(shown) + ")")
    parts.append("الملف لم يتغير. راجع الصفوف دي قبل أي مزامنة.")
    return " | ".join(parts)


def write_outputs(result: SyncResult, stream: Any = None) -> None:
    """أسطر المخرجات اللي الـ workflow بيقراها (GITHUB_OUTPUT)."""
    stream = stream if stream is not None else sys.stdout
    stream.write(f"changed={'true' if result.changed else 'false'}\n")
    stream.write(f"rows={result.rows}\n")
    stream.write(f"sessions={result.sessions}\n")
    stream.write(f"newest={result.newest}\n")


# ---------------------------------------------------------------------------
# تنبيه تليجرام (مرة في اليوم لكل نوع)
# ---------------------------------------------------------------------------
def cairo_today(now: Optional[dt.datetime] = None) -> str:
    from zoneinfo import ZoneInfo

    moment = now or dt.datetime.now(ZoneInfo("Africa/Cairo"))
    return moment.date().isoformat()


def alerts_enabled(env: Optional[Dict[str, str]] = None) -> bool:
    """نسخة مطابقة لـ constants.alerts_enabled (سطر 104-118).

    النسخة دي موجودة عشان وظيفة المزامنة بتسحب scripts/ و data/ بس، فمبتقدرش
    تستورد constants.py. القاعدة: المتغير مش موجود = مفعّل، وفاضي = معطّل.
    """
    source = os.environ if env is None else env
    raw = source.get("ALERTS_ENABLED")
    if raw is None:
        return True
    return str(raw).strip().lower() == "true"


def _alarm_key() -> str:
    return hashlib.md5(f"alarm|{ALERT_KIND}".encode("utf-8")).hexdigest()


def _already_told_today(
    uri: str, day: str, connect: Optional[Callable[..., Any]] = None
) -> bool:
    """هل بعتنا نفس التنبيه النهاردة؟ أي فشل بيرجع False (يعني ابعت)."""
    if not uri:
        return False
    if connect is None:
        try:
            import psycopg2

            connect = psycopg2.connect
        except Exception:  # noqa: BLE001
            return False
    try:
        conn = connect(uri, connect_timeout=10)
    except Exception:  # noqa: BLE001
        return False
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "SELECT sent_at FROM sent_alerts WHERE alert_hash = %s",
                (_alarm_key(),),
            )
            row = cur.fetchone()
        return bool(row) and str(row[0]) == day
    except Exception:  # noqa: BLE001
        return False
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def _mark_told(
    uri: str, day: str, connect: Optional[Callable[..., Any]] = None
) -> None:
    if not uri:
        return
    if connect is None:
        try:
            import psycopg2

            connect = psycopg2.connect
        except Exception:  # noqa: BLE001
            return
    try:
        conn = connect(uri, connect_timeout=10)
    except Exception:  # noqa: BLE001
        return
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO sent_alerts (alert_hash, sent_at) VALUES (%s, %s) "
                "ON CONFLICT (alert_hash) DO UPDATE SET sent_at = EXCLUDED.sent_at",
                (_alarm_key(), day),
            )
    except Exception:  # noqa: BLE001
        pass
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass


def telegram_post(token: str, chat_id: str, text: str, timeout_s: int = 15) -> bool:
    """إرسال واحد لتليجرام. مبيرفعش استثناء. نص الخطأ فيه التوكن، فبنسجل النوع بس."""
    data = urllib.parse.urlencode({"chat_id": chat_id, "text": text}).encode()
    request = urllib.request.Request(
        f"https://api.telegram.org/bot{token}/sendMessage", data=data
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout_s) as response:
            return 200 <= getattr(response, "status", 200) < 300
    except Exception as exc:  # noqa: BLE001
        print(f"تعذر إرسال تنبيه تليجرام ({type(exc).__name__})", file=sys.stderr)
        return False


def notify_failure(
    reason: str,
    uri: str,
    env: Optional[Dict[str, str]] = None,
    connect: Optional[Callable[..., Any]] = None,
    post: Optional[Callable[[str, str, str], bool]] = None,
    now: Optional[dt.datetime] = None,
) -> int:
    """تنبيه واحد في اليوم لكل نوع. بيرجع 0 دايمًا: التنبيه مايفشّلش التشغيلة."""
    source = os.environ if env is None else env
    if not alerts_enabled(source):
        print("التنبيهات معطلة (ALERTS_ENABLED)، مفيش رسالة.")
        return 0
    token = (source.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat_id = (source.get("TELEGRAM_CHAT_ID") or "").strip()
    if not token or not chat_id:
        print("تليجرام غير مهيأ: مفيش توكن أو Chat ID.", file=sys.stderr)
        return 0
    day = cairo_today(now)
    if _already_told_today(uri, day, connect):
        print(f"اتبعتناه النهاردة ({day})، مفيش رسالة تانية.")
        return 0
    text = ALERT_TEXT.format(reason=(reason or "غير معروف").strip())
    if not (post or telegram_post)(token, chat_id, text):
        print("التنبيه اتبعت؟ لا. تليجرام رفض أو الشبكة وقعت.", file=sys.stderr)
        return 0
    _mark_told(uri, day, connect)
    print(f"اتبعت تنبيه تليجرام ({day}).")
    return 0


# ---------------------------------------------------------------------------
# الواجهة
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="مزامنة نسخة SQLite في المستودع من PostgreSQL (إضافة بس)."
    )
    parser.add_argument("--db", default=str(DEFAULT_DB_PATH), help="مسار ملف SQLite")
    parser.add_argument(
        "--uri", default=None, help="رابط PostgreSQL (الافتراضي من البيئة)"
    )
    parser.add_argument(
        "--dry-run", action="store_true", help="قارن واطبع، من غير كتابة"
    )
    parser.add_argument(
        "--output",
        default=None,
        help="ملف المخرجات (الافتراضي: GITHUB_OUTPUT لو موجود)",
    )
    parser.add_argument(
        "--notify-failure",
        metavar="REASON",
        default=None,
        help="ابعت تنبيه فشل واحد (مرة في اليوم) بكود خروج 0",
    )
    return parser


def main(
    argv: Optional[Sequence[str]] = None,
    env: Optional[Dict[str, str]] = None,
    connect: Optional[Callable[..., Any]] = None,
    post: Optional[Callable[..., bool]] = None,
) -> int:
    args = build_parser().parse_args(argv)
    source = os.environ if env is None else env
    uri = args.uri or (source.get("POSTGRES_URI") or "").strip()

    if args.notify_failure is not None:
        return notify_failure(args.notify_failure, uri, source, connect, post)

    result = sync(Path(args.db), uri, connect=connect, dry_run=args.dry_run)
    output_path = args.output or source.get("GITHUB_OUTPUT")
    if output_path:
        try:
            with open(output_path, "a", encoding="utf-8") as handle:
                write_outputs(result, handle)
        except OSError as exc:
            print(f"تعذر كتابة مخرجات الـ workflow ({type(exc).__name__})")
    if result.code != EXIT_OK:
        print(f"::error::مزامنة نسخة SQLite فشلت: {result.reason}")
    return result.code


if __name__ == "__main__":
    raise SystemExit(main())
