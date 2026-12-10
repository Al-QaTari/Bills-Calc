"""تاريخ الاستحقاق: تقويم زي ما هو، مع سطر توضيحي للعطلة.

قرار مبني على اللي البنك المركزي بينشره: استحقاقات بتقع في عطلات، والآجال من
مضاعفات 7، فالإصدار بيستقر في يوم عمل. مفيش إزاحة للتاريخ نفسه.
"""

from datetime import date
from pathlib import Path

from ui.secondary_sale_calculator import maturity_date_for

SRC = (
    Path(__file__).resolve().parent.parent / "ui" / "secondary_sale_calculator.py"
).read_text(encoding="utf-8")


def test_holiday_landing_date_is_not_shifted():
    # 2026-12-07 يوم اثنين + 5 أيام = السبت 2026-12-12 (عطلة أسبوعية)
    assert maturity_date_for(date(2026, 12, 7), 5) == date(2026, 12, 12)
    assert maturity_date_for(date(2026, 12, 7), 5).weekday() == 5
    # وعطلة رسمية: 2027-01-07 (عيد الميلاد المجيد) يوم خميس، والتاريخ بيفضل زي ما هو
    assert maturity_date_for(date(2026, 12, 8), 30) == date(2027, 1, 7)


def test_caption_under_the_date_cards_explains_holiday_collection():
    assert "إذا وقع في عطلة، فالتحصيل أول يوم عمل" in SRC
    # السطر تحت كروت التواريخ، ومفيش أي إزاحة لأول يوم عمل في الكود
    assert "maturity_date_for(sale_date, remaining_days)" in SRC
    for banned in ("BDay", "business_day", "CustomBusinessDay", "bdate_range"):
        assert banned not in SRC
