"""
ملء الجلسات الناقصة في جدول العوائد من صفحة "البيانات التاريخية" الرسمية للبنك المركزي.

ليه الأداة دي موجودة: التحديث الدوري بيسحب آخر جلستين بس من صفحة النتائج، فأي جلسة
فاتت (السكرابر وقع، أو الموقع كان واقف) ما بتتعوّضش أبدًا. الصفحة التاريخية فيها كل
العطاءات لأي فترة، فبنقارنها بالقاعدة ونضيف الناقص بس.

بيشتغل أوتوماتيك في workflow التحديث (الأحد والخميس) بعد سحب آخر النتائج، بـ --apply.
تشغيله من غير --apply تجربة (dry-run): بيطبع اللي هيتضاف ومش بيكتب أي حاجة.

قواعد الأمان (مهمة):
- الكتابة بس مع --apply، جوه معاملة واحدة. الإضافة بـ INSERT ... ON CONFLICT DO NOTHING.
  الاستثناءات (كلها UPDATE بشرط ضيق على جدول العوائد بس، ومفيش حذف أبدًا):
  1) عمود "issue_date" (تاريخ الإصدار الرسمي): بيتضاف للجدول لو مش موجود، وبيتملي للصف
     اللي فاضي فيه بـ UPDATE ... WHERE issue_date IS NULL بعد مطابقة واضحة (الأجل +
     العائد + الأسبوع) مع الصفحة الرسمية.
  2) تاريخ الحفظ (scrape_date): بيتصلّح بس للصف اللي تاريخه متأخر عن القيمة المتوقعة
     بأكتر من SCRAPE_DATE_REPAIR_AFTER_DAYS (apply_scrape_repairs).
  3) العائد: بيتصلّح بس للصف اللي عائده لسه القيمة القديمة المتوقعة بالظبط (apply_stale_fixes).
  أي مطابقة مش واضحة بتتساب زي ما هي وبتتسجّل. جدول المحفظة (tbill_purchases) مش بيتلمس.
- الهدف الافتراضي PostgreSQL (POSTGRES_URI): لو المتغير مش موجود بيقف، مفيش بديل صامت.
  --target sqlite:المسار بيضيف نسخة SQLite المحفوظة في المستودع (data/cbe_historical_data.db)
  عشان تفضل زي PostgreSQL. كل هدف مستقل: فشل واحد مايوقفش التاني.
- لو الصفحة الرسمية واقفة أو مش بترد: تحذير في اللوج، مفيش كتابة، والـ workflow يكمل.
- صف التاريخ الرسمي بيعرض تاريخ الإصدار (الثلاثاء) مش تاريخ الجلسة. تاريخ الجلسة
  بيتحسب (الأحد لـ 91/273، الخميس لـ 182/364) ولو طلع يوم تاني (إجازة) الصف مش
  بيتضاف ويتسجّل "يحتاج مراجعة".
- لو العائد في القاعدة مختلف عن الرسمي لنفس الأسبوع: تعارض، بيتسجّل ومش بيتلمس.
"""

import argparse
import asyncio
import os
import sys
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import constants as C
import db_access
from gaps import (
    DATE_FORMAT,
    ISSUE_DATE_COLUMN,
    ISSUE_OFFSET_DAYS_BY_TENOR,
    SESSION_WEEKDAY_BY_TENOR,
    parse_session_date,
)
from tenors import normalize_tenor
from timeutil import cairo_now

HISTORY_URL = "https://www.cbe.org.eg/ar/auctions/egp-t-bills/historical-data"
EXPECTED_COLUMNS = 10
# ترتيب أعمدة الجدول الرسمي: المدة، ISIN، الإصدار، الاستحقاق، المطلوب، المقدم،
# المقبول، أدنى عائد، أعلى عائد، متوسط العائد المرجح (للمقبول)
COL_TENOR, COL_ISIN, COL_ISSUE, COL_MATURITY, COL_YIELD = 0, 1, 2, 3, 9

MIN_YIELD_EXCLUSIVE = 0.0
MAX_YIELD = 60.0
MIN_TENOR_DAYS = 7
MAX_TENOR_DAYS = 800
YIELD_TOLERANCE = 0.0005
# أقصى فرق بين تاريخ الجلسة وتاريخ الإصدار: الأحد (2) والخميس (5) وتأجيل الإجازات (6)
MAX_SESSION_TO_ISSUE_DAYS = 6
MAX_REJECTED_FRACTION = 0.10
MIN_MATCH_RATIO = 0.80
DEFAULT_MAX_INSERT = 50


class FetchError(RuntimeError):
    """الصفحة الرسمية مش متاحة دلوقتي (مش خطأ في الكود، وهنحاول في التشغيل الجاي)."""


@dataclass(frozen=True)
class OfficialAuction:
    tenor: int
    isin: str
    issue: date
    maturity: date
    yield_pct: float


@dataclass
class Plan:
    to_insert: List[Dict[str, Any]] = field(default_factory=list)
    already_present: int = 0
    conflicts: List[Dict[str, Any]] = field(default_factory=list)
    needs_review: List[Dict[str, Any]] = field(default_factory=list)
    skipped_old: int = 0
    skipped_future: int = 0
    issue_fills: List[Dict[str, Any]] = field(default_factory=list)
    issue_ambiguous: List[Dict[str, Any]] = field(default_factory=list)
    issue_unmatched: int = 0
    scrape_repairs: List[Dict[str, Any]] = field(default_factory=list)
    issue_unmatched_rows: List[Dict[str, Any]] = field(default_factory=list)
    issue_pending: int = 0
    stale_fixes: List[Dict[str, Any]] = field(default_factory=list)


# ---------------------------------------------------------------------------
# قراءة الجدول الرسمي والتحقق منه
# ---------------------------------------------------------------------------
def _parse_number(text: str) -> float:
    return float(str(text).replace(",", "").strip())


def parse_official_rows(
    raw_rows: Iterable[Sequence[str]],
) -> Tuple[List[OfficialAuction], List[Tuple[Any, str]]]:
    """حوّل صفوف الجدول النصية لعطاءات، وارفض أي صف مش سليم مع ذكر السبب."""
    accepted: Dict[Tuple[int, date], OfficialAuction] = {}
    conflicted = set()  # مفاتيح اتعارضت: أي صف تالت لنفس المفتاح مايرجّعهاش
    rejected: List[Tuple[Any, str]] = []
    for raw in raw_rows:
        row = [str(cell).strip() for cell in raw]
        if len(row) != EXPECTED_COLUMNS:
            rejected.append((row, "عدد الأعمدة غير متوقع"))
            continue
        try:
            tenor = int(row[COL_TENOR])
            issue = parse_session_date(row[COL_ISSUE])
            maturity = parse_session_date(row[COL_MATURITY])
            yield_pct = _parse_number(row[COL_YIELD])
        except ValueError:
            rejected.append((row, "قيمة غير رقمية"))
            continue
        if issue is None or maturity is None:
            rejected.append((row, "تاريخ غير صالح"))
            continue
        if not MIN_TENOR_DAYS <= tenor <= MAX_TENOR_DAYS:
            rejected.append((row, "أجل غير معقول"))
            continue
        if (maturity - issue).days != tenor:
            rejected.append((row, "الأجل لا يطابق الفرق بين الإصدار والاستحقاق"))
            continue
        if not MIN_YIELD_EXCLUSIVE < yield_pct < MAX_YIELD:
            rejected.append((row, "عائد غير معقول"))
            continue
        auction = OfficialAuction(
            tenor=tenor,
            isin=row[COL_ISIN],
            issue=issue,
            maturity=maturity,
            yield_pct=round(yield_pct, 3),
        )
        key = (tenor, issue)
        if key in conflicted:
            rejected.append((row, "نفس الأجل والإصدار بعائدين مختلفين"))
            continue
        previous = accepted.get(key)
        if previous is not None and previous.yield_pct != auction.yield_pct:
            rejected.append((row, "نفس الأجل والإصدار بعائدين مختلفين"))
            accepted.pop(key)
            conflicted.add(key)
            continue
        accepted[key] = auction
    ordered = sorted(accepted.values(), key=lambda a: (a.issue, a.tenor))
    return ordered, rejected


def extract_rows_from_html(html: str) -> List[List[str]]:
    """استخرج صفوف الجداول اللي أول خلية فيها رقم (المدة) من HTML الصفحة."""
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    rows: List[List[str]] = []
    for tr in soup.find_all("tr"):
        cells = [td.get_text(strip=True) for td in tr.find_all("td")]
        if len(cells) == EXPECTED_COLUMNS and cells[0].isdigit():
            rows.append(cells)
    return rows


async def fetch_official_rows(from_date: date, to_date: date) -> List[List[str]]:
    """افتح الصفحة الرسمية واطلب الفترة من النموذج (نفس خطوات المستخدم) واقرأ الجداول."""
    try:
        return await _fetch_official_rows(from_date, to_date)
    except Exception as exc:  # noqa: BLE001
        raise FetchError(f"{type(exc).__name__}: {exc}") from exc


async def _fetch_official_rows(from_date: date, to_date: date) -> List[List[str]]:
    from playwright.async_api import async_playwright

    from cbe_scraper import ensure_chromium_installed

    await asyncio.to_thread(ensure_chromium_installed)
    timeout_ms = int(getattr(C, "SCRAPER_TIMEOUT_SECONDS", 60)) * 1000
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        try:
            context = await browser.new_context(
                user_agent=getattr(C, "USER_AGENT", None), locale="ar-EG"
            )
            page = await context.new_page()
            response = await page.goto(
                HISTORY_URL, timeout=timeout_ms, wait_until="networkidle"
            )
            if not response or not response.ok:
                raise RuntimeError(
                    f"فشل تحميل الصفحة التاريخية: {response.status if response else 'لا استجابة'}"
                )
            await page.wait_for_selector("#fromDate", state="attached")
            await page.evaluate(
                """([fromValue, toValue]) => {
                    const from = document.getElementById('fromDate');
                    if (from._flatpickr) { from._flatpickr.setDate(fromValue, true, 'd/m/Y'); }
                    else { from.value = fromValue; }
                    document.getElementById('toDate').value = toValue;
                    document.getElementById('btnsubmit').click();
                }""",
                [from_date.strftime(DATE_FORMAT), to_date.strftime(DATE_FORMAT)],
            )
            await page.wait_for_selector("table td", timeout=timeout_ms)
            await asyncio.sleep(2)
            return extract_rows_from_html(await page.content())
        finally:
            await browser.close()


# ---------------------------------------------------------------------------
# المقارنة مع القاعدة
# ---------------------------------------------------------------------------
def infer_session_date(tenor: int, issue: date) -> Tuple[Optional[date], str]:
    """تاريخ الجلسة المتوقع = الإصدار ناقص يومين (الأحد) أو خمسة (الخميس)."""
    nominal = normalize_tenor(tenor)
    if nominal not in SESSION_WEEKDAY_BY_TENOR:
        return None, "أجل غير أساسي"
    session = issue - timedelta(days=ISSUE_OFFSET_DAYS_BY_TENOR[nominal])
    if session.weekday() != SESSION_WEEKDAY_BY_TENOR[nominal]:
        return None, "يوم الجلسة المتوقع مختلف عن المعتاد (غالبًا إجازة)"
    return session, ""


def build_plan(
    official: Sequence[OfficialAuction],
    db_rows: Sequence[Tuple[int, str, float]],
    since: date,
    today: date,
    issue_map: Optional[Dict[Tuple[int, str], Optional[str]]] = None,
) -> Plan:
    """قارن العطاءات الرسمية بصفوف القاعدة (الأجل، تاريخ الجلسة، العائد).

    issue_map: (الأجل، تاريخ الجلسة) -> تاريخ الإصدار الرسمي المخزّن (أو None).
    الصف اللي تاريخ إصداره معروف بيتطابق على التاريخ ده مباشرة، ومش بيدخل في
    مطابقة الأسبوع لعطاء تاني.
    """
    issue_map = issue_map or {}
    db_by_nominal: Dict[int, List[Tuple[date, float, str, int]]] = {}
    known_issue: Dict[Tuple[int, date], Tuple[float, int, str]] = {}
    known_issue_exact: Dict[Tuple[int, date], Tuple[float, int, str]] = {}
    db_keys = set()
    for tenor, session_text, yield_pct in db_rows:
        parsed = parse_session_date(session_text)
        if parsed is None:
            continue
        nominal = normalize_tenor(tenor)
        stored_issue = parse_session_date(issue_map.get((int(tenor), session_text)))
        if stored_issue is not None:
            entry = (yield_pct, int(tenor), session_text)
            known_issue.setdefault((nominal, stored_issue), entry)
            known_issue_exact[(int(tenor), stored_issue)] = entry
        else:
            db_by_nominal.setdefault(nominal, []).append(
                (parsed, yield_pct, session_text, int(tenor))
            )
        db_keys.add((int(tenor), session_text))

    plan = Plan()
    for auction in official:
        if auction.issue <= since:
            plan.skipped_old += 1
            continue
        nominal = normalize_tenor(auction.tenor)
        stored = known_issue_exact.get((auction.tenor, auction.issue))
        if stored is None:
            stored = known_issue.get((nominal, auction.issue))
        if stored is not None:
            if abs(stored[0] - auction.yield_pct) <= YIELD_TOLERANCE:
                plan.already_present += 1
            else:
                plan.conflicts.append(
                    {
                        "tenor": auction.tenor,
                        "issue": auction.issue.strftime(DATE_FORMAT),
                        "yield": auction.yield_pct,
                        "db_session": "إصدار " + auction.issue.strftime(DATE_FORMAT),
                        "db_yield": stored[0],
                        "db_rows": [
                            {
                                "tenor": stored[1],
                                "session_date": stored[2],
                                "yield": stored[0],
                            }
                        ],
                    }
                )
            continue
        window = [
            (session, y, text, row_tenor)
            for session, y, text, row_tenor in db_by_nominal.get(nominal, [])
            if 0 <= (auction.issue - session).days <= MAX_SESSION_TO_ISSUE_DAYS
        ]
        if any(abs(w[1] - auction.yield_pct) <= YIELD_TOLERANCE for w in window):
            plan.already_present += 1
            continue
        info = {
            "tenor": auction.tenor,
            "issue": auction.issue.strftime(DATE_FORMAT),
            "yield": auction.yield_pct,
        }
        if window:
            info["db_session"] = window[0][0].strftime(DATE_FORMAT)
            info["db_yield"] = window[0][1]
            info["db_rows"] = [
                {"tenor": w[3], "session_date": w[2], "yield": w[1]} for w in window
            ]
            plan.conflicts.append(info)
            continue
        session, reason = infer_session_date(auction.tenor, auction.issue)
        if session is None:
            info["reason"] = reason
            plan.needs_review.append(info)
            continue
        if session > today:
            plan.skipped_future += 1
            continue
        session_text = session.strftime(DATE_FORMAT)
        if (auction.tenor, session_text) in db_keys:
            info["reason"] = "تاريخ الجلسة المتوقع موجود بالفعل لنفس الأجل"
            plan.needs_review.append(info)
            continue
        info["session_date"] = session_text
        plan.to_insert.append(info)
    return plan


def check_plan_is_sane(plan: Plan, parsed_count: int, rejected_count: int) -> None:
    """وقف التنفيذ لو الصفحة أو القاعدة شكلهم غلط (بدل ما نكتب حاجة غلط)."""
    if parsed_count == 0:
        raise RuntimeError("الصفحة الرسمية ما رجّعتش أي عطاء سليم")
    total_rows = parsed_count + rejected_count
    if rejected_count / total_rows > MAX_REJECTED_FRACTION:
        raise RuntimeError(
            f"صفوف مرفوضة كتير ({rejected_count} من {total_rows}): شكل الصفحة اتغيّر على الأغلب"
        )
    compared = (
        plan.already_present
        + len(plan.to_insert)
        + len(plan.conflicts)
        + len(plan.needs_review)
        + plan.skipped_future
    )
    if compared == 0:
        raise RuntimeError("لا توجد عطاءات داخل الفترة للمقارنة")
    if plan.already_present / compared < MIN_MATCH_RATIO:
        raise RuntimeError(
            "نسبة التطابق مع القاعدة منخفضة "
            f"({plan.already_present} من {compared}): القاعدة أو الصفحة مش زي المتوقع"
        )


MAX_STALE_FIXES = 20
# بنسحب من الصفحة الرسمية أسبوعين قبل بداية القاعدة: قاعدة التصليح محتاجة نتيجة
# الأسبوع اللي قبل أول عطاء في القاعدة (وإلا أول أسبوع ما يتقارنش بالسابق).
OFFICIAL_LOOKBACK_DAYS = 14


def official_fetch_start(since: date) -> date:
    return since - timedelta(days=OFFICIAL_LOOKBACK_DAYS)


def plan_stale_fixes(official: Sequence[OfficialAuction], plan: Plan) -> None:
    """صلّح العائد المخزّن لو هو بالظبط نتيجة العطاء اللي قبله بأسبوع (حفظ قديم).

    القاعدة الضيقة: صف في أسبوع إصدار I عائده يساوي (±0.0005) النتيجة الرسمية
    للإصدار اللي قبله (I - 7 أيام) لنفس الأجل، ومختلف عن نتيجة I الرسمية. ده توقيع
    سكرابر قديم قرأ الصفحة قبل ما تتحدّث. أي فرق تاني بيفضل تعارض بيتسجّل ومش بيتلمس.
    """
    exact = {(a.tenor, a.issue): a.yield_pct for a in official}
    by_nominal: Dict[Tuple[int, date], List[float]] = {}
    for a in official:
        by_nominal.setdefault((normalize_tenor(a.tenor), a.issue), []).append(
            a.yield_pct
        )
    remaining: List[Dict[str, Any]] = []
    for conflict in plan.conflicts:
        issue = parse_session_date(conflict["issue"])
        left = []
        for row in conflict.get("db_rows", []):
            previous = (
                exact.get((conflict["tenor"], issue - timedelta(days=7)))
                if issue
                else None
            )
            if previous is None and issue:
                options = by_nominal.get(
                    (normalize_tenor(conflict["tenor"]), issue - timedelta(days=7)), []
                )
                previous = options[0] if len(options) == 1 else None
            is_stale = (
                previous is not None
                and abs(row["yield"] - previous) <= YIELD_TOLERANCE
                and abs(row["yield"] - conflict["yield"]) > YIELD_TOLERANCE
            )
            if is_stale:
                plan.stale_fixes.append(
                    {
                        "tenor": row["tenor"],
                        "session_date": row["session_date"],
                        "old": row["yield"],
                        "new": conflict["yield"],
                        "issue": conflict["issue"],
                    }
                )
            else:
                left.append(row)
        if not conflict.get("db_rows") or left:
            conflict["db_rows"] = left
            remaining.append(conflict)
    plan.conflicts = remaining


# اتفاق التطبيق: scrape_date = بداية يوم الجلسة بتوقيت القاهرة، متحوّلة لـ UTC
# (زي ما السكرابر بيعمل بالظبط). الرسم البياني والفلاتر بيقروا العمود ده كتاريخ العطاء.
SCRAPE_DATE_REPAIR_AFTER_DAYS = 3


def expected_scrape_utc(session_text: str) -> datetime:
    """بداية يوم الجلسة بتوقيت القاهرة بالـ UTC (نفس حساب cbe_scraper)."""
    import pandas as pd

    parsed = parse_session_date(session_text)
    if parsed is None:
        raise ValueError(f"تاريخ جلسة غير صالح: {session_text!r}")
    stamp = pd.Timestamp(parsed).tz_localize(
        "Africa/Cairo", ambiguous=True, nonexistent="shift_forward"
    )
    return stamp.tz_convert("UTC").to_pydatetime()


def _as_utc(value: Any) -> Optional[datetime]:
    import pandas as pd

    try:
        stamp = pd.to_datetime(value, utc=True)
    except (TypeError, ValueError):
        return None
    if pd.isna(stamp):
        return None
    return stamp.to_pydatetime()


def plan_scrape_repairs(
    scrape_map: Dict[Tuple[int, str], Any],
) -> List[Dict[str, Any]]:
    """صفوف تاريخها (scrape_date) متأخر عن يوم جلستها بأكتر من 3 أيام.

    ده بالظبط الغلط اللي حصل في صفوف الملء الأولى (اتخزنت بوقت التشغيل بدل يوم
    الجلسة، فظهرت في الرسم البياني على آخر التاريخ). الصفوف العادية فرقها يوم واحد
    بالظبط، فمفيش خطر إنها تتلمس. بنصلّح scrape_date بس وبالقيمة المتوقعة.
    """
    repairs: List[Dict[str, Any]] = []
    for (tenor, session_text), raw in sorted(scrape_map.items()):
        actual = _as_utc(raw)
        if actual is None or parse_session_date(session_text) is None:
            continue
        expected = expected_scrape_utc(session_text)
        if actual - expected > timedelta(days=SCRAPE_DATE_REPAIR_AFTER_DAYS):
            repairs.append(
                {
                    "tenor": tenor,
                    "session_date": session_text,
                    "scrape_date": expected,
                    "old": actual,
                }
            )
    return repairs


def plan_issue_fills(
    official: Sequence[OfficialAuction],
    db_rows: Sequence[Tuple[int, str, float]],
    issue_map: Dict[Tuple[int, str], Optional[str]],
    plan: Plan,
) -> None:
    """املي تاريخ الإصدار الرسمي للصفوف الفاضية بمطابقة واضحة بس.

    المطابقة: نفس الأجل الأساسي + نفس العائد (±0.0005) + الإصدار بعد الجلسة بـ 0-6 أيام.
    لو فيه أكتر من احتمال، بنختار اللي تاريخ جلسته المتوقع = تاريخ الجلسة المخزّن،
    ولو لسه مش واحد: غامض، بيتساب فاضي. وأي إصدار اتطابق مع صفين مختلفين لنفس
    الأجل (بنفس الأجل بالظبط)، الاتنين بيتساب فاضيين (مش بنخمّن).
    """
    latest_issue = max((a.issue for a in official), default=None)
    by_nominal: Dict[int, List[OfficialAuction]] = {}
    for auction in official:
        by_nominal.setdefault(normalize_tenor(auction.tenor), []).append(auction)

    claimed: Dict[Tuple[int, date], List[Tuple[int, str]]] = {}
    for key, stored in issue_map.items():
        parsed_issue = parse_session_date(stored)
        if parsed_issue is not None:
            claimed.setdefault((int(key[0]), parsed_issue), []).append(key)

    candidates: List[Tuple[Tuple[int, str], int, date, float]] = []
    for tenor, session_text, yield_pct in db_rows:
        key = (int(tenor), session_text)
        if issue_map.get(key):
            continue  # فيه قيمة مخزّنة (حتى لو مش تاريخ صالح): ما نلمسهاش
        session = parse_session_date(session_text)
        if session is None:
            continue
        nominal = normalize_tenor(tenor)
        found = [
            a
            for a in by_nominal.get(nominal, [])
            if 0 <= (a.issue - session).days <= MAX_SESSION_TO_ISSUE_DAYS
            and abs(a.yield_pct - yield_pct) <= YIELD_TOLERANCE
        ]
        same_tenor = [a for a in found if a.tenor == int(tenor)]
        if same_tenor:
            found = same_tenor  # أجل غير أساسي (336 مثلًا) بيتطابق مع نفس أجله الرسمي
        if len(found) > 1:
            exact = [
                a for a in found if infer_session_date(a.tenor, a.issue)[0] == session
            ]
            if exact:
                found = exact
        if len(found) == 1:
            candidates.append((key, int(tenor), found[0].issue, yield_pct))
        elif len(found) > 1:
            plan.issue_ambiguous.append(
                {
                    "tenor": int(tenor),
                    "session_date": session_text,
                    "reason": "أكتر من إصدار رسمي مطابق",
                }
            )
        elif (
            latest_issue is not None
            and session + timedelta(days=min(ISSUE_OFFSET_DAYS_BY_TENOR.values()))
            > latest_issue
        ):
            plan.issue_pending += (
                1  # عطاء لسه ما نزلش في الصفحة الرسمية (الإصدار بعد آخر إصدار فيها)
            )
        else:
            plan.issue_unmatched += 1
            plan.issue_unmatched_rows.append(
                {"tenor": int(tenor), "session_date": session_text, "yield": yield_pct}
            )

    for key, exact_tenor, issue, _ in candidates:
        claimed.setdefault((exact_tenor, issue), []).append(key)
    for key, exact_tenor, issue, _ in candidates:
        if len(claimed[(exact_tenor, issue)]) > 1:
            plan.issue_ambiguous.append(
                {
                    "tenor": key[0],
                    "session_date": key[1],
                    "reason": f"أكتر من صف بيطابق إصدار {issue.strftime(DATE_FORMAT)}",
                }
            )
        else:
            plan.issue_fills.append(
                {
                    "tenor": key[0],
                    "session_date": key[1],
                    "issue_date": issue.strftime(DATE_FORMAT),
                }
            )


# ---------------------------------------------------------------------------
# القاعدة
# ---------------------------------------------------------------------------
def make_engine(target: str):
    """target: "postgres" (من POSTGRES_URI) أو "sqlite:المسار". مفيش بديل صامت."""
    from sqlalchemy import create_engine

    if target.startswith("sqlite:"):
        path = target[len("sqlite:") :]
        if not path or not os.path.isfile(path):
            raise RuntimeError(f"ملف SQLite غير موجود: {path or '(فاضي)'}")
        return create_engine(f"sqlite:///{path}"), "sqlite"
    if target != "postgres":
        raise RuntimeError(f"هدف غير معروف: {target}")
    uri = os.environ.get("POSTGRES_URI")
    if not uri:
        raise RuntimeError("POSTGRES_URI غير موجود: مفيش بديل محلي صامت.")
    engine = db_access.connect_engine(
        uri,
        purpose="backfill_history",
        pool_pre_ping=True,
        connect_args={"connect_timeout": 10},
    )
    return engine, "postgres"


def load_db_rows(conn) -> List[Tuple[int, str, float]]:
    from sqlalchemy import text

    result = conn.execute(
        text(
            f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}", '
            f'"{C.YIELD_COLUMN_NAME}" FROM "{C.TABLE_NAME}"'
        )
    )
    return [(int(t), str(s), float(y)) for t, s, y in result.fetchall()]


def has_issue_column(conn) -> bool:
    from sqlalchemy import inspect

    columns = inspect(conn).get_columns(C.TABLE_NAME)
    return any(c["name"] == ISSUE_DATE_COLUMN for c in columns)


def ensure_issue_column(engine, kind: str) -> bool:
    """أضف عمود issue_date (TEXT، يقبل NULL) لو مش موجود. إضافة بس. بيرجّع True لو اتضاف."""
    from sqlalchemy import text

    with engine.connect() as conn:
        if has_issue_column(conn):
            return False
    clause = "IF NOT EXISTS " if kind == "postgres" else ""
    with engine.connect() as conn:
        with conn.begin():
            conn.execute(
                text(
                    f'ALTER TABLE "{C.TABLE_NAME}" ADD COLUMN {clause}"{ISSUE_DATE_COLUMN}" TEXT'
                )
            )
    return True


def load_issue_dates(conn) -> Dict[Tuple[int, str], Optional[str]]:
    """(الأجل، تاريخ الجلسة) -> تاريخ الإصدار المخزّن. فاضي لو العمود لسه مش موجود."""
    from sqlalchemy import text

    if not has_issue_column(conn):
        return {}
    result = conn.execute(
        text(
            f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}", '
            f'"{ISSUE_DATE_COLUMN}" FROM "{C.TABLE_NAME}"'
        )
    )
    return {(int(t), str(s)): (str(i) if i else None) for t, s, i in result.fetchall()}


def load_scrape_dates(conn) -> Dict[Tuple[int, str], Any]:
    from sqlalchemy import text

    result = conn.execute(
        text(
            f'SELECT "{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}", '
            f'"{C.DATE_COLUMN_NAME}" FROM "{C.TABLE_NAME}"'
        )
    )
    return {(int(t), str(s)): d for t, s, d in result.fetchall()}


def _scrape_param(kind: str, value: datetime) -> Any:
    return value.strftime("%Y-%m-%d %H:%M:%S+00:00") if kind == "sqlite" else value


def apply_scrape_repairs(conn, kind: str, repairs: Sequence[Dict[str, Any]]) -> int:
    """UPDATE لعمود scrape_date بس، وللصف اللي لسه متأخر عن القيمة المتوقعة بأكتر من 3 أيام."""
    from sqlalchemy import text

    statement = text(
        f'UPDATE "{C.TABLE_NAME}" SET "{C.DATE_COLUMN_NAME}" = :value '
        f'WHERE "{C.TENOR_COLUMN_NAME}" = :tenor '
        f'AND "{C.SESSION_DATE_COLUMN_NAME}" = :session '
        f'AND "{C.DATE_COLUMN_NAME}" > :cutoff'
    )
    updated = 0
    for row in repairs:
        cutoff = row["scrape_date"] + timedelta(days=SCRAPE_DATE_REPAIR_AFTER_DAYS)
        result = conn.execute(
            statement,
            {
                "value": _scrape_param(kind, row["scrape_date"]),
                "tenor": int(row["tenor"]),
                "session": row["session_date"],
                "cutoff": _scrape_param(kind, cutoff),
            },
        )
        updated += max(result.rowcount, 0)
    return updated


def apply_stale_fixes(conn, fixes: Sequence[Dict[str, Any]]) -> int:
    """UPDATE لعمود العائد بس، لصف عائده لسه القيمة القديمة المتوقعة."""
    from sqlalchemy import text

    statement = text(
        f'UPDATE "{C.TABLE_NAME}" SET "{C.YIELD_COLUMN_NAME}" = :new '
        f'WHERE "{C.TENOR_COLUMN_NAME}" = :tenor '
        f'AND "{C.SESSION_DATE_COLUMN_NAME}" = :session '
        f'AND ABS("{C.YIELD_COLUMN_NAME}" - :old) < 0.0005'
    )
    updated = 0
    for row in fixes:
        result = conn.execute(
            statement,
            {
                "new": float(row["new"]),
                "tenor": int(row["tenor"]),
                "session": row["session_date"],
                "old": float(row["old"]),
            },
        )
        updated += max(result.rowcount, 0)
    return updated


def verify_scrape_dates(
    before: Dict[Tuple[int, str], Any],
    after: Dict[Tuple[int, str], Any],
    repairs: Sequence[Dict[str, Any]],
    inserted_rows: Sequence[Dict[str, Any]],
) -> List[str]:
    """أي scrape_date مش في خطة التصليح ما اتغيّرش، وكل مصلَّح وكل صف جديد قيمته المتوقعة."""
    problems: List[str] = []
    fixed = {(int(r["tenor"]), r["session_date"]) for r in repairs}
    for key, old in before.items():
        if key in fixed:
            continue
        if _as_utc(after.get(key)) != _as_utc(old):
            problems.append(f"scrape_date اتغيّر لصف مش في الخطة: {key}")
    for key in fixed | {(int(r["tenor"]), r["session_date"]) for r in inserted_rows}:
        if _as_utc(after.get(key)) != expected_scrape_utc(key[1]):
            problems.append(f"scrape_date مش بالقيمة المتوقعة: {key}")
    return problems


def apply_issue_fills(conn, fills: Sequence[Dict[str, Any]]) -> int:
    """UPDATE لعمود issue_date بس، وللصف الفاضي بس (IS NULL). بيرجّع عدد الصفوف."""
    from sqlalchemy import text

    statement = text(
        f'UPDATE "{C.TABLE_NAME}" SET "{ISSUE_DATE_COLUMN}" = :issue '
        f'WHERE "{C.TENOR_COLUMN_NAME}" = :tenor '
        f'AND "{C.SESSION_DATE_COLUMN_NAME}" = :session '
        f'AND "{ISSUE_DATE_COLUMN}" IS NULL'
    )
    updated = 0
    for row in fills:
        result = conn.execute(
            statement,
            {
                "issue": row["issue_date"],
                "tenor": int(row["tenor"]),
                "session": row["session_date"],
            },
        )
        updated += max(result.rowcount, 0)
    return updated


def verify_issue_dates(
    before: Dict[Tuple[int, str], Optional[str]],
    after: Dict[Tuple[int, str], Optional[str]],
    fills: Sequence[Dict[str, Any]],
    inserted_rows: Sequence[Dict[str, Any]],
) -> List[str]:
    """أي تاريخ إصدار كان مخزّن ما اتغيّرش، وكل تعبئة وكل صف جديد ليه إصداره."""
    problems: List[str] = []
    for key, old in before.items():
        if old and after.get(key) != old:
            problems.append(f"تاريخ إصدار قديم اتغيّر: {key}")
    for row in fills:
        key = (int(row["tenor"]), row["session_date"])
        if after.get(key) != row["issue_date"]:
            problems.append(f"تاريخ الإصدار مااتملاش: {key}")
    for row in inserted_rows:
        key = (int(row["tenor"]), row["session_date"])
        if after.get(key) != row["issue"]:
            problems.append(f"تاريخ إصدار الصف الجديد غلط: {key}")
    return problems


def insert_missing(conn, kind: str, rows: Sequence[Dict[str, Any]]) -> int:
    """INSERT ... ON CONFLICT DO NOTHING لكل صف. يرجّع عدد الصفوف اللي اتكتبت فعلًا."""
    from sqlalchemy import text

    statement = text(
        f'INSERT INTO "{C.TABLE_NAME}" '
        f'("{C.TENOR_COLUMN_NAME}", "{C.YIELD_COLUMN_NAME}", '
        f'"{C.SESSION_DATE_COLUMN_NAME}", "{C.DATE_COLUMN_NAME}", "{ISSUE_DATE_COLUMN}") '
        "VALUES (:tenor, :yield, :session_date, :scrape_date, :issue_date) "
        f'ON CONFLICT ("{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}") DO NOTHING'
    )
    inserted = 0
    for row in rows:
        result = conn.execute(
            statement,
            {
                "tenor": int(row["tenor"]),
                "yield": float(row["yield"]),
                "session_date": row["session_date"],
                "scrape_date": _scrape_param(
                    kind, expected_scrape_utc(row["session_date"])
                ),
                "issue_date": row["issue"],
            },
        )
        inserted += max(result.rowcount, 0)
    return inserted


def verify_after_apply(
    before: Sequence[Tuple[int, str, float]],
    after: Sequence[Tuple[int, str, float]],
    inserted_rows: Sequence[Dict[str, Any]],
) -> List[str]:
    """تأكد إن الصفوف القديمة زي ما هي وإن كل صف جديد موجود بعائده."""
    problems: List[str] = []
    after_map = {(t, s): y for t, s, y in after}
    for t, s, y in before:
        if (t, s) not in after_map:
            problems.append(f"صف قديم اختفى: {t} {s}")
        elif abs(after_map[(t, s)] - y) > 1e-9:
            problems.append(f"صف قديم اتغيّر: {t} {s}")
    for row in inserted_rows:
        key = (int(row["tenor"]), row["session_date"])
        if key not in after_map:
            problems.append(f"صف جديد مش موجود: {key}")
        elif abs(after_map[key] - float(row["yield"])) > 0.0005:
            problems.append(f"عائد الصف الجديد مختلف: {key}")
    if len(after) != len(before) + len(inserted_rows):
        problems.append(
            f"عدد الصفوف بعد التنفيذ {len(after)} مش {len(before)} + {len(inserted_rows)}"
        )
    return problems


# ---------------------------------------------------------------------------
# التقرير والتشغيل
# ---------------------------------------------------------------------------
def format_report(plan: Plan, since: date, apply: bool, label: str = "") -> str:
    lines = [
        f"[{label}] المقارنة من بعد {since.strftime(DATE_FORMAT)}",
        f"موجود بالفعل في القاعدة: {plan.already_present}",
        f"ناقص وهيتضاف: {len(plan.to_insert)}",
        f"تعارض في العائد (مش هيتلمس): {len(plan.conflicts)}",
        f"يحتاج مراجعة (مش هيتضاف): {len(plan.needs_review)}",
        f"قبل بداية الفترة (اتخطّى): {plan.skipped_old}",
    ]
    if plan.skipped_future:
        lines.append(f"جلسات مستقبلية (اتخطّت): {plan.skipped_future}")
    lines.append(
        f"تاريخ إصدار رسمي هيتملي لصفوف موجودة: {len(plan.issue_fills)}"
        f" | غامض (هيتساب فاضي): {len(plan.issue_ambiguous)}"
        f" | مفيش مطابقة رسمية: {plan.issue_unmatched}"
        f" | في انتظار الصفحة الرسمية: {plan.issue_pending}"
    )
    for row in plan.issue_fills[:5]:
        lines.append(
            f"  ~ أجل {row['tenor']} | جلسة {row['session_date']} -> إصدار {row['issue_date']}"
        )
    if len(plan.issue_fills) > 5:
        lines.append(f"  ~ ... و{len(plan.issue_fills) - 5} صف تاني")
    if plan.stale_fixes:
        lines.append(
            f"تصليح عائد محفوظ قديم (= نتيجة الأسبوع اللي قبله بالظبط): {len(plan.stale_fixes)}"
        )
        for row in plan.stale_fixes:
            lines.append(
                f"  ~ أجل {row['tenor']} | جلسة {row['session_date']} | "
                f"{row['old']}% -> {row['new']}% (إصدار {row['issue']})"
            )
    for row in plan.issue_unmatched_rows[:20]:
        lines.append(
            f"  ? صف مالوش مطابقة رسمية: أجل {row['tenor']} | جلسة {row['session_date']} | عائد {row['yield']}%"
        )
    if len(plan.issue_unmatched_rows) > 20:
        lines.append(f"  ? ... و{len(plan.issue_unmatched_rows) - 20} صف تاني")
    if plan.scrape_repairs:
        lines.append(
            f"تصليح تاريخ الحفظ (scrape_date) لصفوف اتحفظت بوقت التشغيل: {len(plan.scrape_repairs)}"
        )
        for row in plan.scrape_repairs[:5]:
            lines.append(
                f"  ~ أجل {row['tenor']} | جلسة {row['session_date']} -> {row['scrape_date']:%Y-%m-%d %H:%M} UTC"
            )
    for row in plan.issue_ambiguous:
        lines.append(
            f"  ? إصدار غامض: أجل {row['tenor']} جلسة {row['session_date']} ({row['reason']})"
        )
    for row in plan.to_insert:
        lines.append(
            f"  + أجل {row['tenor']} | جلسة {row['session_date']} "
            f"(إصدار {row['issue']}) | عائد {row['yield']}%"
        )
    for row in plan.conflicts:
        lines.append(
            f"  ! تعارض: أجل {row['tenor']} إصدار {row['issue']} الرسمي {row['yield']}% "
            f"والقاعدة {row['db_yield']}% (جلسة {row['db_session']})"
        )
    for row in plan.needs_review:
        lines.append(
            f"  ? مراجعة: أجل {row['tenor']} إصدار {row['issue']} عائد {row['yield']}% "
            f"({row['reason']})"
        )
    lines.append(
        "وضع التنفيذ: INSERT للصفوف الناقصة، وUPDATE للأعمدة المذكورة فوق بس "
        "(إصدار فاضي، تاريخ حفظ متأخر، عائد قديم مطابق للأسبوع اللي قبله). مفيش حذف."
        if apply
        else "تجربة فقط (dry-run): لم يتم تعديل أي شيء. أضف --apply للتنفيذ."
    )
    return "\n".join(lines)


def _annotate(level: str, message: str) -> None:
    """في GitHub Actions بتظهر كتحذير ظاهر في ملخص التشغيل."""
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::{level}::{message}")


@dataclass
class Target:
    name: str
    engine: Any
    kind: str
    db_rows: List[Tuple[int, str, float]]
    since: date
    issue_map: Dict[Tuple[int, str], Optional[str]] = field(default_factory=dict)
    scrape_map: Dict[Tuple[int, str], Any] = field(default_factory=dict)


def _open_target(spec: str, since_arg: Optional[str]) -> Target:
    engine, kind = make_engine(spec)
    try:
        with engine.connect() as conn:
            db_rows = load_db_rows(conn)
            issue_map = load_issue_dates(conn)
            scrape_map = load_scrape_dates(conn)
        if not db_rows:
            raise RuntimeError("جدول العوائد فاضي: ده مش المكان المناسب للملء التاريخي")
        db_dates = [d for d in (parse_session_date(s) for _, s, _ in db_rows) if d]
        if not db_dates:
            raise RuntimeError("لا توجد تواريخ جلسات صالحة في الجدول")
        since = parse_session_date(since_arg) if since_arg else min(db_dates)
        if since is None:
            raise RuntimeError("--since لازم تكون بصيغة DD/MM/YYYY")
        return Target(spec, engine, kind, db_rows, since, issue_map, scrape_map)
    except Exception:
        engine.dispose()
        raise


class _VerifyFailed(Exception):
    """التحقق جوه المعاملة فشل: بنرمي الاستثناء عشان الـ rollback يحصل."""

    def __init__(self, problems: Sequence[str], summary: str):
        super().__init__(summary)
        self.problems = list(problems)
        self.summary = summary


def _process_target(
    target: Target,
    official: Sequence[OfficialAuction],
    rejected_count: int,
    today: date,
    apply: bool,
    max_insert: int,
) -> int:
    plan = build_plan(official, target.db_rows, target.since, today, target.issue_map)
    plan_stale_fixes(official, plan)
    if len(plan.stale_fixes) > MAX_STALE_FIXES:
        raise RuntimeError(
            f"عدد تصليحات العائد {len(plan.stale_fixes)} أكبر من الحد {MAX_STALE_FIXES}: لم يتم تنفيذ شيء"
        )
    fixed_yield = {
        (int(f["tenor"]), f["session_date"]): float(f["new"]) for f in plan.stale_fixes
    }
    rows_after_fix = [
        (t, s, fixed_yield.get((int(t), s), y)) for t, s, y in target.db_rows
    ]
    plan_issue_fills(official, rows_after_fix, target.issue_map, plan)
    plan.scrape_repairs = plan_scrape_repairs(target.scrape_map)
    print(format_report(plan, target.since, apply=apply, label=target.name))
    check_plan_is_sane(plan, len(official), rejected_count)
    for row in plan.conflicts:
        _annotate(
            "warning",
            f"[{target.name}] تعارض عائد أجل {row['tenor']} إصدار {row['issue']}: "
            f"الرسمي {row['yield']}% والقاعدة {row['db_yield']}% (لم يتم تعديل شيء)",
        )
    for row in plan.issue_unmatched_rows[:10]:
        _annotate(
            "warning",
            f"[{target.name}] صف مالوش مطابقة رسمية: أجل {row['tenor']} جلسة {row['session_date']} عائد {row['yield']}%",
        )
    for row in plan.needs_review:
        _annotate(
            "warning",
            f"[{target.name}] عطاء يحتاج مراجعة أجل {row['tenor']} إصدار {row['issue']}: {row['reason']}",
        )
    for row in plan.issue_ambiguous:
        _annotate(
            "warning",
            f"[{target.name}] تاريخ الإصدار غامض لأجل {row['tenor']} جلسة {row['session_date']}: {row['reason']}",
        )
    if not apply:
        return 0
    if (
        not plan.to_insert
        and not plan.issue_fills
        and not plan.scrape_repairs
        and not plan.stale_fixes
    ):
        print(f"[{target.name}] لا يوجد ما يُضاف أو يتملي.")
        return 0
    if len(plan.to_insert) > max_insert:
        raise RuntimeError(
            f"عدد الصفوف الجديدة {len(plan.to_insert)} أكبر من الحد {max_insert}: لم يتم تنفيذ شيء"
        )
    if ensure_issue_column(target.engine, target.kind):
        print(f"[{target.name}] اتضاف عمود {ISSUE_DATE_COLUMN} (فاضي لحد ما يتملي).")
    # التنفيذ والتحقق جوه نفس المعاملة: لو أي فحص فشل بنعمل rollback والقاعدة ترجع
    # زي ما كانت بالظبط (قبل كده التحقق كان بعد الـ commit، فالصف الغلط كان بيفضل).
    try:
        with target.engine.connect() as conn:
            with conn.begin():
                fixed = apply_stale_fixes(conn, plan.stale_fixes)
                filled = apply_issue_fills(conn, plan.issue_fills)
                repaired = apply_scrape_repairs(conn, target.kind, plan.scrape_repairs)
                inserted = insert_missing(conn, target.kind, plan.to_insert)
                after = load_db_rows(conn)
                after_issue = load_issue_dates(conn)
                after_scrape = load_scrape_dates(conn)
                problems = verify_after_apply(rows_after_fix, after, plan.to_insert)
                problems += verify_issue_dates(
                    target.issue_map, after_issue, plan.issue_fills, plan.to_insert
                )
                problems += verify_scrape_dates(
                    target.scrape_map, after_scrape, plan.scrape_repairs, plan.to_insert
                )
                counts_ok = (
                    inserted == len(plan.to_insert)
                    and filled == len(plan.issue_fills)
                    and repaired == len(plan.scrape_repairs)
                    and fixed == len(plan.stale_fixes)
                )
                if problems or not counts_ok:
                    raise _VerifyFailed(
                        problems,
                        f"اتضاف {inserted} من {len(plan.to_insert)}"
                        f" واتملى إصدار {filled} من {len(plan.issue_fills)}"
                        f" واتصلّح تاريخ حفظ {repaired} من {len(plan.scrape_repairs)}"
                        f" واتصلّح عائد {fixed} من {len(plan.stale_fixes)}",
                    )
    except _VerifyFailed as failure:
        for problem in failure.problems:
            print(f"[{target.name}] خطأ تحقق: {problem}")
        print(f"[{target.name}] {failure.summary}")
        print(
            f"[{target.name}] التحقق فشل: اتعمل rollback ومفيش حاجة اتغيّرت في القاعدة."
        )
        return 1
    print(
        f"[{target.name}] تم إضافة {inserted} صف وتعبئة تاريخ إصدار {filled} صف"
        f" وتصليح تاريخ حفظ {repaired} صف وتصليح عائد {fixed} صف والتحقق منهم."
    )
    return 0


def run(args: argparse.Namespace) -> int:
    specs = args.target or ["postgres"]
    targets: List[Target] = []
    failed = 0
    for spec in specs:
        try:
            targets.append(_open_target(spec, args.since))
        except Exception as exc:  # noqa: BLE001
            failed = 1
            print(f"[{spec}] تعذر فتح الهدف: {exc}", file=sys.stderr)
            _annotate("warning", f"الملء التاريخي: تعذر فتح {spec}")
    if not targets:
        return 2
    try:
        today = cairo_now().date()
        if args.official_json:
            import json

            with open(args.official_json, encoding="utf-8") as handle:
                raw_rows = json.load(handle)
        else:
            try:
                raw_rows = asyncio.run(
                    fetch_official_rows(
                        official_fetch_start(min(t.since for t in targets)), today
                    )
                )
            except FetchError as exc:
                print(
                    f"الصفحة التاريخية الرسمية غير متاحة دلوقتي، مفيش تعديل. هنحاول في التشغيل الجاي. ({exc})"
                )
                _annotate(
                    "warning", "الصفحة التاريخية الرسمية غير متاحة: لم يتم ملء أي جلسة"
                )
                return 0
        official, rejected = parse_official_rows(raw_rows)
        for target in targets:
            try:
                failed = max(
                    failed,
                    _process_target(
                        target,
                        official,
                        len(rejected),
                        today,
                        args.apply,
                        args.max_insert,
                    ),
                )
            except Exception as exc:  # noqa: BLE001
                failed = 2
                print(f"[{target.name}] توقف الملء: {exc}", file=sys.stderr)
                _annotate("warning", f"الملء التاريخي توقف في {target.name}: {exc}")
        return failed
    finally:
        for target in targets:
            target.engine.dispose()


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="ملء جلسات العوائد الناقصة من الصفحة الرسمية (تجربة افتراضيًا)."
    )
    parser.add_argument("--apply", action="store_true", help="نفّذ الكتابة فعلًا")
    parser.add_argument(
        "--target",
        action="append",
        help='"postgres" (الافتراضي) أو "sqlite:المسار". ممكن تتكرر.',
    )
    parser.add_argument(
        "--since",
        help="ابدأ بعد التاريخ ده (DD/MM/YYYY). الافتراضي: أول جلسة في كل قاعدة",
    )
    parser.add_argument(
        "--official-json", help="ملف JSON بصفوف الصفحة الرسمية (للاختبار بدون إنترنت)"
    )
    parser.add_argument("--max-insert", type=int, default=DEFAULT_MAX_INSERT)
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return run(args)
    except Exception as exc:  # noqa: BLE001
        print(f"❌ توقف الملء التاريخي: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
