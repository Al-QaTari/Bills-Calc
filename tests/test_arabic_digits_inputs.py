"""الأرقام العربية في حقول الحاسبة: «٢٥٬٠٠٠» و«٢٥٫١٣٠» لازم تحسب زي «25,000» و«25.130».

الحقل الوحيد اللي بياخد نص هو القيمة الاسمية (حقل نصي منسّق بفواصل الآلاف)، فده
المسار الحقيقي اللي بيتحول فيه النص لرقم. العائد والضريبة حقول أرقام في المتصفح
(`st.number_input`)، يعني اللي بيوصل لبايثون رقم مش نص، ومفيش هناك تحويل نصوص
أصلًا؛ اللي بنثبته هنا إن الرقم نفسه بيدخل في الحساب صح في الحاسبتين.
"""

import pytest

import constants as C
from treasury_core.calculations import analyze_secondary_sale, calculate_primary_yield
from treasury_core.models import PrimaryYieldInput, SecondarySaleInput
from utils import format_face_value, parse_face_value, validate_face_value

ARABIC_FORMS = [
    ("٢٥٬٠٠٠", 25000.0),
    ("٢٥,٠٠٠", 25000.0),
    ("٢٥ ٠٠٠", 25000.0),
    ("٢٥٠٠٠", 25000.0),
    ("۲۵٬۰۰۰", 25000.0),  # الأرقام الفارسية
    ("٢٥٫١٣٠", 25.13),
    ("٢٥.١٣٠", 25.13),
    ("٢٠", 20.0),
]


@pytest.mark.parametrize("raw,expected", ARABIC_FORMS)
def test_arabic_digits_reach_the_same_number(raw, expected):
    assert parse_face_value(raw) == pytest.approx(expected)


def test_arabic_face_value_passes_validation_and_round_trips():
    parsed = parse_face_value("٢٥٬٠٠٠")
    assert validate_face_value(parsed) is None
    # اللي بيتعرض للمستخدم بعد الإدخال: نفس الرقم بفواصل الآلاف الإنجليزية
    assert format_face_value(parsed) == "25,000"


def test_arabic_face_value_computes_the_primary_yield_exactly_like_ascii():
    arabic = parse_face_value("٢٥٬٠٠٠")
    ascii_ = parse_face_value("25,000")
    from_arabic = calculate_primary_yield(
        PrimaryYieldInput(face_value=arabic, yield_rate=25.130, tenor=91, tax_rate=20.0)
    )
    from_ascii = calculate_primary_yield(
        PrimaryYieldInput(face_value=ascii_, yield_rate=25.130, tenor=91, tax_rate=20.0)
    )

    assert from_arabic.purchase_price == pytest.approx(from_ascii.purchase_price)
    assert from_arabic.net_return == pytest.approx(from_ascii.net_return)
    assert from_arabic.purchase_price > 0


def test_arabic_face_value_computes_the_secondary_sale_exactly_like_ascii():
    arabic = parse_face_value("٢٥٬٠٠٠")
    ascii_ = parse_face_value("25,000")
    common = dict(
        original_yield=25.130,
        original_tenor=91,
        holding_days=30,
        secondary_yield=24.000,
        tax_rate=20.0,
    )
    from_arabic = analyze_secondary_sale(
        SecondarySaleInput(face_value=arabic, **common)
    )
    from_ascii = analyze_secondary_sale(SecondarySaleInput(face_value=ascii_, **common))

    assert from_arabic.sale_price == pytest.approx(from_ascii.sale_price)
    assert from_arabic.net_profit == pytest.approx(from_ascii.net_profit)


def test_arabic_amount_that_is_not_a_multiple_of_the_step_is_refused():
    parsed = parse_face_value("٢٥٬٠٠١")
    assert parsed == pytest.approx(25001.0)
    assert validate_face_value(parsed) is not None  # رسالة عربية، مش قبول صامت


def test_arabic_decimal_separator_is_not_read_as_a_thousands_separator():
    # «٢٥٫١٣٠» نسبة، مش 25130: الفاصلة العربية العشرية بتتحول لنقطة
    assert parse_face_value("٢٥٫١٣٠") == pytest.approx(25.130)
    assert parse_face_value("٢٥٬١٣٠") == pytest.approx(25130.0)


def test_the_minimum_amount_in_arabic_is_accepted():
    assert parse_face_value("٢٥٬٠٠٠") == pytest.approx(float(C.MIN_T_BILL_AMOUNT))
