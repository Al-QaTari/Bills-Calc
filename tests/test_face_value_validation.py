"""Face value must be at least 25,000 and a multiple of 25,000."""

import pytest

from utils import format_face_value, parse_face_value, validate_face_value


@pytest.mark.parametrize(
    "value", [25000, 25000.0, 50000, 75000.0, 100000, 1_000_000, 10_000_000]
)
def test_valid_amounts(value):
    assert validate_face_value(value) is None


@pytest.mark.parametrize("value", [0, 1, 10000, 24999.99, -25000])
def test_below_minimum_rejected(value):
    msg = validate_face_value(value)
    assert msg and "25,000" in msg


@pytest.mark.parametrize("value", [30000, 25001, 37500, 60000.5, 99999])
def test_non_multiples_rejected(value):
    msg = validate_face_value(value)
    assert msg and "مضاعفات" in msg


@pytest.mark.parametrize("value", [None, "abc", float("nan")])
def test_garbage_rejected(value):
    assert validate_face_value(value)


# --- الحقل النصي: القراءة والتنسيق -----------------------------------------


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("25,000", 25000),
        ("250,000", 250000),
        ("25000", 25000),
        (" 25 000 ", 25000),
        ("٢٥٬٠٠٠", 25000),  # أرقام عربية بفاصل آلاف عربي
        ("۳۷۵٬۰۰۰", 375000),  # أرقام فارسية
        ("10,000,000", 10000000),
        ("-5,000", -5000),
        (25000, 25000),
    ],
)
def test_parse_face_value_accepts_grouped_input(raw, expected):
    assert parse_face_value(raw) == expected


@pytest.mark.parametrize("raw", [None, "", "   ", "abc", "٢٥ الف", True, "25,00.0.0"])
def test_parse_face_value_rejects_garbage(raw):
    assert parse_face_value(raw) is None


@pytest.mark.parametrize(
    "value, expected",
    [(25000, "25,000"), (250000, "250,000"), (10000000, "10,000,000")],
)
def test_format_face_value_groups_thousands(value, expected):
    assert format_face_value(value) == expected


@pytest.mark.parametrize("value", [10025000, 999999999])
def test_above_maximum_rejected(value):
    msg = validate_face_value(value)
    assert msg and "أعلى" in msg


def test_parsed_grouped_input_round_trips():
    """اللي بيتكتب بفواصل آلاف بيتقرا صح ويتنسّق تاني بنفس الشكل."""
    for value in (25000, 375000, 10000000):
        assert parse_face_value(format_face_value(value)) == value


# ---------------- F8: inf مرفوض عند التحقق، ورسالة ValueError بتفضل زي ما هي ----------------
def test_infinity_is_rejected_at_validation():
    from pydantic import ValidationError

    from treasury_core.models import PrimaryYieldInput, SecondarySaleInput

    with pytest.raises(ValidationError):
        PrimaryYieldInput(
            face_value=float("inf"), yield_rate=25.5, tenor=91, tax_rate=20
        )
    with pytest.raises(ValidationError):
        SecondarySaleInput(
            face_value=float("inf"),
            original_yield=25.5,
            original_tenor=364,
            holding_days=100,
            secondary_yield=26.0,
            tax_rate=20,
        )


def test_a_value_error_from_inside_keeps_its_own_text():
    from treasury_core.calculations import calculate_primary_yield
    from treasury_core.models import PrimaryYieldInput

    # model_construct بيتخطى التحقق عشان نوصل للحساب نفسه
    bad = PrimaryYieldInput.model_construct(
        face_value=25000, yield_rate=-1, tenor=91, tax_rate=20
    )
    with pytest.raises(ValueError) as caught:
        calculate_primary_yield(bad)
    assert "معدل العائد" in str(caught.value)
    assert "خطأ غير متوقع" not in str(caught.value)
