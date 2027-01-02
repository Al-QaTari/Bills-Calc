"""سقف واحد لكل كمية في المنتجين: العائد الثانوي 50%، والضريبة 100%.

الحاسبة الأساسية بتقف عند 50% (ui/primary_yield_calculator.py)، والحاسبة
الثانوية كانت بتقبل أي عائد. السقف هنا في النموذج، في مكان واحد، فمافيش مسار
بيقدر يعديه.
"""

import pytest
from pydantic import ValidationError

from treasury_core.calculations import analyze_secondary_sale
from treasury_core.models import SecondarySaleInput


def _input(**over):
    base = dict(
        face_value=500000.0,
        original_yield=25.13,
        original_tenor=364,
        holding_days=91,
        secondary_yield=24.0,
        tax_rate=20.0,
    )
    base.update(over)
    return SecondarySaleInput(**base)


def test_the_secondary_yield_ceiling_is_fifty():
    # 50% نفسها مقبولة، و50.001 مرفوضة عند النموذج.
    assert analyze_secondary_sale(_input(secondary_yield=50.0)).net_profit is not None
    with pytest.raises(ValidationError) as raised:
        _input(secondary_yield=50.001)
    assert "secondary_yield" in str(raised.value)


def test_the_tax_ceiling_is_one_hundred():
    assert analyze_secondary_sale(_input(tax_rate=100.0)).net_profit is not None
    with pytest.raises(ValidationError) as raised:
        _input(tax_rate=100.1)
    assert "tax_rate" in str(raised.value)


def test_a_non_positive_secondary_yield_is_refused():
    with pytest.raises(ValidationError) as raised:
        _input(secondary_yield=0.0)
    assert "secondary_yield" in str(raised.value)
