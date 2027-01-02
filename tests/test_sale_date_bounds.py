"""تاريخ البيع لازم يقع بين الإصدار والاستحقاق.

البيع قبل الإصدار مش موجود، وبعد الاستحقاق استحقاق مش بيع. القاعدة في
ledger.sale_date_problem، والواجهة بتقفل زرار الحفظ بيها، والـAPI بيرفضها كمان.
"""

from datetime import date, timedelta

from ledger import sale_date_problem

ROW = {
    "issue_date": date(2026, 1, 8),
    "maturity_date": date(2026, 1, 8) + timedelta(days=91),
}


def test_a_sale_inside_the_window_is_accepted():
    assert sale_date_problem(date(2026, 2, 1), ROW) is None
    # الحدود نفسها مقبولة: يوم الإصدار ويوم الاستحقاق.
    assert sale_date_problem(ROW["issue_date"], ROW) is None
    assert sale_date_problem(ROW["maturity_date"], ROW) is None


def test_a_sale_before_the_issue_date_is_refused_in_arabic():
    problem = sale_date_problem(ROW["issue_date"] - timedelta(days=1), ROW)
    assert problem is not None
    assert "الإصدار" in problem


def test_a_sale_after_maturity_is_refused_in_arabic():
    problem = sale_date_problem(ROW["maturity_date"] + timedelta(days=1), ROW)
    assert problem is not None
    assert "الاستحقاق" in problem
