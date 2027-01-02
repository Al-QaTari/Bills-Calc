"""الاستحقاق = الإصدار + الأجل، في حدود الطيء المعروف.

الأجل 336 و357 بيتعرضوا كـ364، فالفرق بيوصل 28 يوم وده مقبول. إذن 364 يوم
باستحقاق 30 يوم تناقض (334 يوم فرق) ولازم يترفض برسالة تقول المتوقع.
"""

from datetime import date, timedelta

from ledger import MATURITY_TOLERANCE_DAYS, maturity_problem

ISSUE = date(2026, 1, 8)


def test_an_exact_maturity_passes():
    assert maturity_problem(ISSUE, 364, ISSUE + timedelta(days=364)) is None


def test_the_known_fold_passes():
    # 357 يوم متسجلين على أجل 364: فرق 7 أيام، والطيء مقبول.
    assert maturity_problem(ISSUE, 364, ISSUE + timedelta(days=357)) is None
    # 336 على 364: فرق 28 يوم، لسه جوه الحد.
    assert maturity_problem(ISSUE, 364, ISSUE + timedelta(days=336)) is None
    # ويوم أو يومين انزياح تقويمي.
    assert maturity_problem(ISSUE, 91, ISSUE + timedelta(days=93)) is None


def test_a_real_contradiction_is_refused_with_the_expected_date():
    problem = maturity_problem(ISSUE, 364, ISSUE + timedelta(days=30))
    assert problem is not None
    # الرسالة بتقول المتوقع والفرق، مش «تاريخ غير صالح».
    assert "364" in problem
    assert "30" in problem or "334" in problem
    assert (ISSUE + timedelta(days=364)).strftime("%d/%m/%Y") in problem


def test_the_threshold_is_far_from_both_ends():
    # الحد بعيد عن أكبر طيء (28) وعن التناقض اللي في التقرير (334).
    assert MATURITY_TOLERANCE_DAYS >= 28
    assert MATURITY_TOLERANCE_DAYS < 100
