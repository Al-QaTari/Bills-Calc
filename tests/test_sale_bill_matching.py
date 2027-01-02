"""مطابقة أرقام البيع مع الإذن المختار: الاسمية والأجل والعائد وتاريخ الشراء.

إذنين بنفس الاسمية ونفس الأجل مش نفس الإذن لو العائد أو تاريخ الإصدار مختلف:
الربح المحقق بيتحسب من عائد الإذن الحقيقي، فتسجيل بيع على الإذن الغلط بيدي رقم
غلط من غير أي خطأ ظاهر.
"""

from datetime import date, timedelta

import ledger


class Inputs:
    """نفس الحقول اللي الحاسبة بتبعتها للمطابقة."""

    def __init__(self, face=500000.0, tenor=364, original_yield=25.13):
        self.face_value = face
        self.original_tenor = tenor
        self.original_yield = original_yield


ROW = {
    "id": 7,
    "face_value": 500000.0,
    "tenor_days": 364,
    "yield_rate": 25.13,
    "issue_date": date(2026, 1, 8),
    "maturity_date": date(2027, 1, 7),
}


def test_the_exact_bill_still_attaches():
    assert ledger.sale_matches_bill(Inputs(), ROW, date(2026, 1, 8)) is None


def test_same_face_and_tenor_but_a_different_yield_is_refused():
    reason = ledger.sale_matches_bill(
        Inputs(original_yield=24.0), ROW, date(2026, 1, 8)
    )
    assert reason is not None
    assert "24.000" in reason and "25.130" in reason


def test_same_face_and_yield_but_a_different_issue_date_is_refused():
    reason = ledger.sale_matches_bill(
        Inputs(), ROW, date(2026, 1, 8) - timedelta(days=30)
    )
    assert reason is not None
    assert "08/01/2026" in reason


def test_a_weekend_of_drift_is_tolerated():
    # سبعة أيام سماحية: فرق نهاية أسبوع أو عطلة مابيوقفش البيع.
    assert ledger.sale_matches_bill(Inputs(), ROW, date(2026, 1, 13)) is None
