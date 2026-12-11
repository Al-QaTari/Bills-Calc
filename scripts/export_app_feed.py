"""ملف بيانات تطبيق الموبايل: data/app_feed.json مبني من PostgreSQL.

ليه الملف ده: تطبيق Flutter بيعرض أرقام البنك المركزي من غير أي بيانات اعتماد
لقاعدة البيانات. الوظيفة دي بتكتب ملف JSON ثابت من جدول العوائد، والملف بيتحفظ
في المستودع في نفس كوميت نسخة SQLite، والتطبيق بيقراه من raw.githubusercontent.

القواعد اللي الملف ده بيمشي عليها:
- PostgreSQL هو المصدر الوحيد، والقراءة من جدول العوائد بس. مفيش أي جدول تاني،
  ومفيش أي حاجة عن محفظة المستخدم.
- الملف دالة في البيانات: نفس الصفوف بتطلع نفس البايتات، فمفيش كوميت من غير
  تغيير حقيقي في البيانات. عشان كده generated_at هو وقت آخر سحب من الموقع
  (أحدث scrape_date) مش وقت بناء الملف.
- أي فشل (قاعدة مش مقروءة، صفر صفوف، صف غير صالح، بناء أو تحقق فشل) بيطلع بكود
  غير صفر، عشان التشغيلة تبقى حمرا بدل ما ينزل ملف ناقص أو قديم.

أكواد الخروج: 0 تمام، 1 قاعدة البيانات مش مقروءة، 2 بيانات غير صالحة أو فاضية،
3 بناء الملف أو التحقق منه فشل.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

PROJECT_DIR = Path(__file__).resolve().parents[1]
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

import constants as C  # noqa: E402

DEFAULT_OUT = PROJECT_DIR / "data" / "app_feed.json"

# نسخة الشكل: التطبيق بيفحصها قبل ما يقرا أي حاجة، فأي تغيير في المفاتيح بيبان.
SCHEMA_VERSION = 1
# أساس الحساب السنوي في كل حاسبات التطبيق (constants.DAYS_IN_YEAR).
BASIS_DAYS = int(C.DAYS_IN_YEAR)
# نفس نافذة الآجال الحالية في التطبيق (tenors.ACTIVE_WINDOW_DAYS).
ACTIVE_WINDOW_DAYS = 120
# سقف عدد الجلسات في الملف: 149 جلسة = 9 كيلوبايت، والنمو ~104 جلسة في السنة.
SESSION_LIMIT = 400
# الآجال اللي بتُطرح يوم الأحد، والباقي يوم الخميس (tenors.SUNDAY_NOMINALS).
SUNDAY_NOMINALS = (91, 273)
# توحيد الأجل: أي عدد أيام قريب من أجل أساسي في الحدود دي بيتحسب أساسي
# (tenors.TOLERANCE_DAYS = 35). من غير التوحيد الملف كان بيطلّع أجل 357 يوم
# مش موجود في التطبيق، وأجل 364 في التطبيق كان ناقصه جزء من تاريخه.
NOMINAL_TENORS = (91, 182, 273, 364)
TOLERANCE_DAYS = 35
SESSION_FORMAT = "%d/%m/%Y"
# نفس الاسم في gaps.ISSUE_DATE_COLUMN (اختبار التطابق بيفحص ده).
ISSUE_COLUMN = "issue_date"

EXIT_OK = 0
EXIT_SOURCE = 1
EXIT_DATA = 2
EXIT_BUILD = 3

SELECT_SQL = (
    f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.YIELD_COLUMN_NAME}", '
    f'"{C.SESSION_DATE_COLUMN_NAME}", "{C.DATE_COLUMN_NAME}", "{ISSUE_COLUMN}" '
    f'FROM "{C.TABLE_NAME}"'
)


class FeedError(RuntimeError):
    """بيانات أو مصدر غير صالح لبناء الملف."""


@dataclass(frozen=True)
class Row:
    """صف واحد في جدول العوائد، بعد التحويل لأنواع بايثون."""

    tenor: int
    yield_pct: float
    session: dt.date
    scraped_at: dt.datetime  # بتوقيت القاهرة
    issue_date: Optional[dt.date] = None


# ---------------------------------------------------------------------------
# القراءة
# ---------------------------------------------------------------------------
def cairo_zone():
    from zoneinfo import ZoneInfo

    return ZoneInfo(C.TIMEZONE)


def as_cairo(value: dt.datetime) -> dt.datetime:
    """وقت من القاعدة بتوقيت القاهرة. الوقت من غير منطقة بيتعامل إنه UTC."""
    if value.tzinfo is None:
        value = value.replace(tzinfo=dt.timezone.utc)
    return value.astimezone(cairo_zone())


def parse_session(value: Any) -> dt.date:
    try:
        return dt.datetime.strptime(str(value).strip(), SESSION_FORMAT).date()
    except (TypeError, ValueError) as exc:
        raise FeedError(f"تاريخ جلسة غير صالح: {value!r}") from exc


def parse_issue(value: Any) -> Optional[dt.date]:
    if value is None or not str(value).strip():
        return None
    return parse_session(value)


def parse_scrape(value: Any) -> dt.datetime:
    if isinstance(value, dt.datetime):
        return as_cairo(value)
    try:
        return as_cairo(dt.datetime.fromisoformat(str(value).strip()))
    except (TypeError, ValueError) as exc:
        raise FeedError(f"وقت سحب غير صالح: {value!r}") from exc


def read_rows(
    uri: str,
    connect: Optional[Callable[..., Any]] = None,
    timeout_s: int = 15,
) -> List[Row]:
    """كل صفوف جدول العوائد من PostgreSQL. أي فشل بيرفع FeedError."""
    if not uri:
        raise FeedError("POSTGRES_URI غير موجود")
    if connect is None:
        import psycopg2  # مستورد هنا عشان الملف يتقرا من غير الدرايفر

        connect = psycopg2.connect
    try:
        conn = connect(uri, connect_timeout=timeout_s)
    except Exception as exc:  # noqa: BLE001
        raise FeedError(
            f"تعذّر الاتصال بقاعدة البيانات ({type(exc).__name__})"
        ) from exc
    try:
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SET statement_timeout = %s", (int(timeout_s) * 1000,))
            cur.execute(SELECT_SQL)
            raw = cur.fetchall()
    except Exception as exc:  # noqa: BLE001
        raise FeedError(f"تعذّرت قراءة جدول العوائد ({type(exc).__name__})") from exc
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass

    rows: List[Row] = []
    for values in raw:
        try:
            tenor, yield_pct, session, scraped, issue = values
            rows.append(
                Row(
                    tenor=int(tenor),
                    yield_pct=float(yield_pct),
                    session=parse_session(session),
                    scraped_at=parse_scrape(scraped),
                    issue_date=parse_issue(issue),
                )
            )
        except (TypeError, ValueError) as exc:
            raise FeedError(
                f"صف غير صالح في قاعدة البيانات ({type(exc).__name__})"
            ) from exc
    return rows


# ---------------------------------------------------------------------------
# الحساب
# ---------------------------------------------------------------------------
def normalize_tenor(days: int) -> int:
    """أقرب أجل أساسي لو داخل التسامح، وإلا الأجل كما هو (tenors.normalize_tenor)."""
    value = int(days)
    nearest = min(NOMINAL_TENORS, key=lambda nominal: abs(nominal - value))
    return nearest if abs(nearest - value) <= TOLERANCE_DAYS else value


def _dedupe(rows: Iterable[Row]) -> List[Row]:
    """صف واحد لكل (أجل موحّد، جلسة)، بنفس قاعدة التطبيق.

    التطبيق بيحتفظ بأول صف بعد ترتيب غير مضمون، فبنختار هنا بقاعدة ثابتة:
    الأجل المطابق للاسم الأساسي أولًا، وبعده الأحدث سحبًا، وبعده الأقرب للأساسي.
    """
    best: Dict[Tuple[int, dt.date], Row] = {}
    score: Dict[Tuple[int, dt.date], Tuple[int, dt.datetime, int]] = {}
    for row in rows:
        key = (normalize_tenor(row.tenor), row.session)
        candidate = (
            1 if row.tenor == key[0] else 0,
            row.scraped_at,
            -abs(row.tenor - key[0]),
        )
        if key not in score or candidate > score[key]:
            score[key] = candidate
            best[key] = row
    return [best[key] for key in sorted(best, key=lambda k: (k[1], k[0]))]


def auction_weekday(session: dt.date, tenor: int) -> str:
    """يوم العطاء: من تاريخ الجلسة الفعلي، ولو مش أحد/خميس من الخريطة المعتادة."""
    if session.weekday() == 6:
        return "sunday"
    if session.weekday() == 3:
        return "thursday"
    return "sunday" if int(tenor) in SUNDAY_NOMINALS else "thursday"


def next_auction(moment: dt.datetime, data_as_of: dt.date) -> dt.date:
    """العطاء القادم بعد لحظة السحب، بنفس قاعدة التطبيق.

    نفس ui/home_page.get_next_auction_date، وفوقها القاعدة اللي في
    ui/home_page.py:604-611: لو اللحظة نفسها يوم عطاء والبيانات فيها جلسة النهارده،
    ننتقل للعطاء اللي بعده.
    """
    base = moment
    if base.weekday() in (3, 6) and data_as_of >= base.date():
        base = base + dt.timedelta(days=1)
    days_to_thursday = (3 - base.weekday() + 7) % 7
    days_to_sunday = (6 - base.weekday() + 7) % 7
    next_thursday = base + dt.timedelta(days=days_to_thursday)
    next_sunday = base + dt.timedelta(days=days_to_sunday)
    return (
        next_thursday.date()
        if next_thursday.date() < next_sunday.date()
        else next_sunday.date()
    )


def _iso(value: Optional[dt.date]) -> Optional[str]:
    return None if value is None else value.isoformat()


def build_feed(rows: Sequence[Row]) -> Dict[str, Any]:
    """ابنِ الملف من الصفوف. نفس الصفوف بتطلع نفس البايتات دايمًا."""
    if not rows:
        raise FeedError("قاعدة البيانات رجّعت صفر صف في جدول العوائد")

    rows = _dedupe(rows)
    by_session: Dict[dt.date, Dict[int, Row]] = {}
    latest_by_tenor: Dict[int, Row] = {}
    for row in rows:
        tenor = normalize_tenor(row.tenor)
        by_session.setdefault(row.session, {})[tenor] = row
        current = latest_by_tenor.get(tenor)
        if current is None or row.session > current.session:
            latest_by_tenor[tenor] = row

    newest = max(by_session)
    window_start = newest - dt.timedelta(days=ACTIVE_WINDOW_DAYS)
    active = {
        tenor: row
        for tenor, row in latest_by_tenor.items()
        if row.session >= window_start
    }

    previous_by_tenor: Dict[int, Row] = {}
    for row in rows:
        tenor = normalize_tenor(row.tenor)
        latest = latest_by_tenor[tenor]
        if row.session >= latest.session:
            continue
        current = previous_by_tenor.get(tenor)
        if current is None or row.session > current.session:
            previous_by_tenor[tenor] = row

    generated_at = max(row.scraped_at for row in rows)
    upcoming = next_auction(generated_at, newest)

    tenors: List[Dict[str, Any]] = []
    for tenor in sorted(active):
        row = active[tenor]
        previous = previous_by_tenor.get(tenor)
        tenors.append(
            {
                "days": int(tenor),
                "auction_day": auction_weekday(row.session, tenor),
                "latest": {
                    "session": _iso(row.session),
                    "yield": round(float(row.yield_pct), 3),
                    "change_pp": (
                        None
                        if previous is None
                        else round(float(row.yield_pct - previous.yield_pct), 3)
                    ),
                    "issue_date": _iso(row.issue_date),
                },
            }
        )

    sessions: List[Dict[str, Any]] = []
    for session in sorted(by_session, reverse=True)[:SESSION_LIMIT]:
        yields = {
            str(tenor): round(float(by_session[session][tenor].yield_pct), 3)
            for tenor in sorted(by_session[session])
        }
        sessions.append({"date": session.isoformat(), "yields": yields})

    return {
        "schema": SCHEMA_VERSION,
        "generated_at": generated_at.isoformat(),
        "basis_days": BASIS_DAYS,
        "data_as_of": newest.isoformat(),
        "next_auction": {
            "date": upcoming.isoformat(),
            "day": auction_weekday(upcoming, 91),
        },
        "tenors": tenors,
        "sessions": sessions,
    }


# ---------------------------------------------------------------------------
# الكتابة والتحقق
# ---------------------------------------------------------------------------
def render(doc: Dict[str, Any]) -> str:
    return json.dumps(doc, ensure_ascii=False, indent=2) + "\n"


def write_feed(doc: Dict[str, Any], path: Path) -> bool:
    """اكتب الملف لو اتغير. بيرجّع True لو اتحفظ حاجة جديدة.

    البناء في ملف مؤقت وبعده os.replace، فملف نصفي مستحيل يوصل للمستودع.
    """
    path = Path(path)
    payload = render(doc)
    if path.exists() and path.read_text(encoding="utf-8") == payload:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = path.with_name(f".{path.name}.tmp")
    try:
        temp_path.write_text(payload, encoding="utf-8")
        os.replace(temp_path, path)
    finally:
        if temp_path.exists():
            try:
                temp_path.unlink()
            except OSError:
                pass
    return True


def verify_feed(path: Path, expected: Dict[str, Any]) -> None:
    path = Path(path)
    if not path.exists():
        raise FeedError(f"الملف مش موجود: {path}")
    try:
        actual = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise FeedError(
            f"تعذّرت قراءة الملف بعد الكتابة ({type(exc).__name__})"
        ) from exc
    if actual != expected:
        raise FeedError("الملف المكتوب مش مطابق للبيانات")


def write_outputs(doc: Dict[str, Any], changed: bool, stream: Any) -> None:
    stream.write(f"changed={'true' if changed else 'false'}\n")
    stream.write(f"as_of={doc['data_as_of']}\n")
    stream.write(f"generated_at={doc['generated_at']}\n")
    stream.write(f"sessions={len(doc['sessions'])}\n")


# ---------------------------------------------------------------------------
# التشغيل
# ---------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="بناء ملف بيانات تطبيق الموبايل من PostgreSQL.",
    )
    parser.add_argument(
        "--uri", default=None, help="رابط PostgreSQL (افتراضيًا POSTGRES_URI)"
    )
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="مسار ملف JSON")
    parser.add_argument("--output", default=None, help="ملف مخرجات الـ workflow")
    return parser


def main(
    argv: Optional[Sequence[str]] = None,
    env: Optional[Dict[str, str]] = None,
    connect: Optional[Callable[..., Any]] = None,
) -> int:
    args = build_parser().parse_args(argv)
    source = os.environ if env is None else env
    uri = args.uri or (source.get("POSTGRES_URI") or "").strip()
    out = Path(args.out)

    try:
        rows = read_rows(uri, connect=connect)
    except FeedError as exc:
        print(f"::error::تعذّر بناء ملف بيانات التطبيق: {exc}", file=sys.stderr)
        return EXIT_SOURCE

    try:
        doc = build_feed(rows)
    except FeedError as exc:
        print(f"::error::تعذّر بناء ملف بيانات التطبيق: {exc}", file=sys.stderr)
        return EXIT_DATA

    try:
        changed = write_feed(doc, out)
        verify_feed(out, doc)
    except (OSError, FeedError) as exc:
        print(f"::error::تعذّر حفظ ملف بيانات التطبيق: {exc}", file=sys.stderr)
        return EXIT_BUILD

    output_path = args.output or source.get("GITHUB_OUTPUT")
    if output_path:
        try:
            with open(output_path, "a", encoding="utf-8") as handle:
                write_outputs(doc, changed, handle)
        except OSError as exc:
            print(f"تعذّر كتابة مخرجات الـ workflow ({type(exc).__name__})")

    state = "اتحدّث" if changed else "متزامن، مفيش تغيير"
    print(
        f"{state}: {len(doc['sessions'])} جلسة، أحدث جلسة {doc['data_as_of']}، "
        f"وقت السحب {doc['generated_at']}"
    )
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
