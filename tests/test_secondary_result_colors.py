"""لون أرقام نتائج البيع الثانوي: الخسارة حمراء والربح أخضر على الرقم نفسه.

الكارت بيفضل بنفس لونه، فالمستخدم بيشوف الخسارة من الرقم مش من خلفية كارت.
"""

from streamlit.testing.v1 import AppTest


def _body(face, orig_y, ot, hold, sec_y, tax):
    src = f"""
from treasury_core.calculations import analyze_secondary_sale
from treasury_core.models import SecondarySaleInput
from ui.secondary_sale_calculator import display_secondary_results

r = analyze_secondary_sale(SecondarySaleInput(
    face_value={face}, original_yield={orig_y}, original_tenor={ot},
    holding_days={hold}, secondary_yield={sec_y}, tax_rate={tax}))
display_secondary_results(r)
"""
    at = AppTest.from_string(src).run(timeout=30)
    assert not at.exception
    return "".join(m.value for m in at.markdown)


def test_loss_gets_loss_class_and_profit_gets_profit_class():
    # خسارة: العائد الثانوي 45% أعلى بكتير من الأصلي 25% مع 61 يوم متبقية
    loss = _body(25000, 25.0, 91, 30, 45.0, 20)
    assert "metric-value value-loss" in loss
    assert "value-profit" not in loss
    # الخلفية زي ما هي: الكارت الأخضر فضل أخضر، اللون على الرقم بس
    assert "metric-card green-light" in loss

    # ربح: العائد الثانوي 30%
    profit = _body(25000, 25.0, 91, 30, 30.0, 20)
    assert "metric-value value-profit" in profit
    assert "value-loss" not in profit


def test_zero_result_gets_no_colour():
    # يوم واحد متبقي وعائد ثانوي 2,275% بيخلي سعر البيع = سعر الشراء بالظبط -> صفر
    zero = _body(25000, 25.0, 91, 90, 2275.0, 20)
    assert "value-loss" not in zero
    assert "value-profit" not in zero


def test_signed_values_are_isolated_ltr_so_the_minus_stays_in_front():
    """من غير العزل، السالب بيظهر «281.83-» في العربي بدل «-281.83»."""
    loss = _body(25000, 25.0, 91, 30, 45.0, 20)
    assert "\u2066-281.83" in loss
    assert "\u2066-1.20%" in loss
