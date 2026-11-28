import time
import pytest
from fractions import Fraction
from treasury_core.calculations import calculate_primary_yield, analyze_secondary_sale
from treasury_core.models import PrimaryYieldInput, SecondarySaleInput

# اختبارات الأداء والدقة للحسابات


def test_primary_yield_performance():
    """
    اختبار أداء حاسبة العائد الأساسية عند تنفيذ عدد كبير من الحسابات.
    """
    # تجهيز بيانات الاختبار - مجموعة من حالات الحساب المختلفة
    test_cases = []
    for face_value in [1000, 10000, 100000, 1000000]:
        for yield_rate in [15.0, 18.5, 20.0, 22.5, 25.0]:
            for tenor in [91, 182, 273, 364]:
                test_cases.append(
                    {
                        "face_value": face_value,
                        "yield_rate": yield_rate,
                        "tenor": tenor,
                        "tax_rate": 15.0,
                    }
                )

    # قياس الوقت المستغرق للتنفيذ
    start_time = time.time()

    for test_case in test_cases:
        input_model = PrimaryYieldInput(**test_case)
        result = calculate_primary_yield(input_model)

        # التحقق من صحة النتائج الأساسية
        # سعر الشراء بمعادلة مستقلة (Fraction) بدل مجرد "أكبر من صفر"
        expected_price = Fraction(str(test_case["face_value"])) / (
            1 + Fraction(str(test_case["yield_rate"])) / 100 * test_case["tenor"] / 365
        )
        assert float(result.purchase_price) == pytest.approx(
            float(expected_price), abs=0.01
        )
        assert result.gross_return > 0
        assert result.net_return > 0

    end_time = time.time()
    execution_time = end_time - start_time

    # تأكد من أن الحسابات لا تستغرق وقتًا طويلاً
    assert (
        execution_time < 2.0
    ), f"حساب {len(test_cases)} حالة استغرق {execution_time} ثانية، وهذا أطول من المتوقع"


def test_calculation_precision():
    """
    اختبار دقة الحسابات باستخدام حالات معروفة النتائج.
    """
    # حالة اختبار بنتائج محسوبة يدويًا
    test_case = {
        "face_value": 100000.0,
        "yield_rate": 25.0,
        "tenor": 364,
        "tax_rate": 15.0,
    }

    # القيم المتوقعة (محسوبة بدقة)
    expected = {
        "purchase_price": 80043.86,  # محسوب بدقة
        "gross_return": 19956.14,  # محسوب بدقة
        "tax_amount": 2993.42,  # 15% من الربح الإجمالي
        "net_return": 16962.72,  # بعد خصم الضريبة
    }

    # التفاوت المسموح قرش واحد

    input_model = PrimaryYieldInput(**test_case)
    result = calculate_primary_yield(input_model)

    assert float(result.purchase_price) == pytest.approx(
        expected["purchase_price"], abs=0.01
    )
    assert float(result.gross_return) == pytest.approx(
        expected["gross_return"], abs=0.01
    )
    assert float(result.tax_amount) == pytest.approx(expected["tax_amount"], abs=0.01)
    assert float(result.net_return) == pytest.approx(expected["net_return"], abs=0.01)


def test_secondary_sale_edge_cases():
    """
    اختبار حالات حدية لحاسبة البيع الثانوي.
    """
    # حالة 1: فرق بسيط جدًا بين العائد الأصلي والثانوي
    small_diff_case = SecondarySaleInput(
        face_value=100000.0,
        original_yield=25.0,
        original_tenor=364,
        holding_days=30,
        secondary_yield=25.0001,  # فرق ضئيل جدًا
        tax_rate=15.0,
    )

    small_diff_result = analyze_secondary_sale(small_diff_case)

    # التحقق من أن الحساب يعالج هذه الحالة بشكل صحيح
    # نزيد الحد المسموح لأن الفرق الصغير جدًا قد ينتج عنه ربح أكبر من المتوقع
    # قيم مرجعية مستقلة (حساب كسري): سعر البيع 81382.3251 والربح 1338.4655
    assert float(small_diff_result.sale_price) == pytest.approx(81382.3251, abs=0.01)
    assert float(small_diff_result.gross_profit) == pytest.approx(1338.4655, abs=0.01)

    # حالة 2: فترة احتفاظ طويلة قريبة من تاريخ الاستحقاق
    near_maturity_case = SecondarySaleInput(
        face_value=100000.0,
        original_yield=25.0,
        original_tenor=364,
        holding_days=363,  # قبل الاستحقاق بيوم واحد
        secondary_yield=20.0,
        tax_rate=15.0,
    )

    near_maturity_result = analyze_secondary_sale(near_maturity_case)

    # التحقق من أن القيمة تقترب من القيمة الاسمية
    # 100000 / (1 + 0.20 × 1/365) = 99945.2355
    assert float(near_maturity_result.sale_price) == pytest.approx(99945.2355, abs=0.01)
