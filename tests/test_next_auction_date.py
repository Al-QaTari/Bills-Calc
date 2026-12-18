"""العطاء القادم: القاعدة بقت في الدالة نفسها، مش في نقطة النداء.

العطل اللي المستخدم بعته بلقطة شاشة (2026-12-17 بعد 8:36م): بطاقة «العطاء القادم»
بتقول 17/12 و«اليوم» بعد ما جلسة 17/12 تكون مسجّلة ومعروضة تحتها. السبب إن القاعدة
كانت على يوم الأسبوع لوحدها: `(3 - weekday + 7) % 7` بيرجّع صفر يوم الخميس، فأي خميس
بيبقى «النهارده» طول اليوم.

القاعدة الجديدة (نفس api/src/market.ts): أول يوم عطاء بعد آخر جلسة مسجّلة، ولو آخر
جلسة النهارده أو بعده يبقى العطاء اللي بعده، مهما كانت الساعة. مفيش جلسة = النهارده
بيتحسب. التواريخ كلها بتوقيت القاهرة، والتزحزح بيعدي على _shift_days اللي بيحافظ على
المنطقة الزمنية.
"""

from __future__ import annotations

import datetime as dt

import pytz

import constants as C
from ui.home_page import get_next_auction_date

CAIRO = pytz.timezone(C.TIMEZONE)


def _at(year, month, day, hour=9, minute=0):
    """لحظة بتوقيت القاهرة."""
    return CAIRO.localize(dt.datetime(year, month, day, hour, minute))


def test_thursday_with_todays_session_recorded_moves_to_sunday():
    """نفس لقطة الشاشة: خميس 17/12 مسجّل، والساعة 8:36 مساءً."""
    when = _at(2026, 12, 17, 20, 36)
    assert when.weekday() == 3  # الخميس
    date, day = get_next_auction_date(when, dt.date(2026, 12, 17))
    assert (date.date(), day) == (dt.date(2026, 12, 20), "الأحد")


def test_thursday_with_nothing_recorded_stays_today():
    when = _at(2026, 12, 17, 20, 36)
    date, day = get_next_auction_date(when, None)
    assert (date.date(), day) == (dt.date(2026, 12, 17), "الخميس")


def test_friday_and_saturday_go_to_sunday():
    for day_number in (18, 19):
        date, name = get_next_auction_date(_at(2026, 12, day_number), None)
        assert (date.date(), name) == (dt.date(2026, 12, 20), "الأحد")


def test_the_day_after_a_recorded_session_goes_to_the_next_auction_day():
    # أحد 20 مسجّل، والنهارده الاتنين 21
    date, name = get_next_auction_date(_at(2026, 12, 21), dt.date(2026, 12, 20))
    assert (date.date(), name) == (dt.date(2026, 12, 24), "الخميس")
    # خميس 17 مسجّل، والنهارده الجمعة 18
    date, name = get_next_auction_date(_at(2026, 12, 18), dt.date(2026, 12, 17))
    assert (date.date(), name) == (dt.date(2026, 12, 20), "الأحد")


def test_a_recorded_session_in_the_future_still_pushes_forward():
    """جلسة مسجّلة بتاريخ لقدام (ساعة الجهاز غلط): العطاء بعد الجلسة، مش النهارده."""
    date, name = get_next_auction_date(_at(2026, 12, 17), dt.date(2026, 12, 20))
    assert (date.date(), name) == (dt.date(2026, 12, 24), "الخميس")


def test_month_and_year_boundaries():
    # خميس 31/12/2026 مسجّل → أحد 3/1/2027
    assert _at(2026, 12, 31).weekday() == 3
    date, name = get_next_auction_date(_at(2026, 12, 31, 23, 59), dt.date(2026, 12, 31))
    assert (date.date(), name) == (dt.date(2027, 1, 3), "الأحد")
    # وأحد 3/1/2027 مسجّل → خميس 7/1/2027
    date, name = get_next_auction_date(_at(2027, 1, 3), dt.date(2027, 1, 3))
    assert (date.date(), name) == (dt.date(2027, 1, 7), "الخميس")


def test_the_cairo_day_boundary_not_utc():
    """الساعة 00:30 بتوقيت القاهرة يوم الخميس = 22:30 UTC يوم الأربعاء.

    لو الحساب اتعمل بـ UTC، يوم الأسبوع يبقى الأربع، والنتيجة تبقى الخميس 17 بدل
    الأحد 20 (لأن جلسة 17 مسجّلة). الاختبار بيثبت إن اليوم المقروء هو يوم القاهرة.
    """
    when = _at(2026, 12, 17, 0, 30)
    assert when.astimezone(dt.timezone.utc).date() == dt.date(
        2026, 12, 16
    )  # UTC لسه الأربع
    assert when.weekday() == 3
    date, name = get_next_auction_date(when, dt.date(2026, 12, 17))
    assert (date.date(), name) == (dt.date(2026, 12, 20), "الأحد")


def test_the_time_of_day_never_changes_the_answer():
    answers = {
        get_next_auction_date(_at(2026, 12, 17, hour, 0), dt.date(2026, 12, 17))[
            0
        ].date()
        for hour in (0, 6, 12, 18, 23)
    }
    assert answers == {dt.date(2026, 12, 20)}


def test_it_agrees_with_the_feed_exporter():
    """نفس القاعدة في scripts/export_app_feed.py: الاثنان ما يختلفوش أبدًا."""
    import sys

    sys.path.insert(
        0, str(__import__("pathlib").Path(__file__).resolve().parents[1] / "scripts")
    )
    import export_app_feed as feed

    for day in range(1, 29):
        moment = _at(2026, 12, day, 20, 0)
        recorded = dt.date(2026, 12, day) if day % 2 else None
        mine, _ = get_next_auction_date(moment, recorded)
        theirs = feed.next_auction(
            moment, recorded if recorded is not None else dt.date(2026, 11, 30)
        )
        # الـfeed بيمرر دايمًا تاريخ آخر جلسة (مفيش None عنده)، فالمقارنة على الحالة دي
        if recorded is not None:
            assert mine.date() == theirs, day
