"""بطاقة تاريخ الشراء في حاسبة البيع الثانوي: هي اللي بتتعدّل، والباقي بيتحرك معاها.

الشاشة كانت بتثبّت البيع على النهاردة وتحسب الشراء منها. دلوقتي الشراء هو المرساة:
البيع = الشراء + أيام الاحتفاظ، والاستحقاق = الشراء + الأجل. واللي لسه مجاش مايتباعش.
"""

from datetime import datetime, timedelta

from streamlit.testing.v1 import AppTest

import constants as C

SOURCE = """
import pandas as pd
import streamlit as st

from state_manager import StateManager
from ui.secondary_sale_calculator import render_secondary_sale_calculator

StateManager.set("historical_df", pd.DataFrame())
render_secondary_sale_calculator()
"""


def _today():
    import pytz

    return datetime.now(pytz.timezone(C.TIMEZONE)).date()


def _run():
    at = AppTest.from_string(SOURCE).run(timeout=60)
    assert not at.exception, at.exception
    return at


def _cards(at):
    """التواريخ المعروضة في البطاقات الثلاث، من اليمين (الشراء) لليسار."""
    body = "".join(m.value for m in at.markdown)
    return body


def _shown(at, label):
    body = _cards(at)
    i = body.index(label)
    return body[i : i + 200]


def test_the_three_cards_default_to_purchase_today_minus_holding_days():
    at = _run()
    today = _today()
    holding = 30
    tenor = 91
    purchase = today - timedelta(days=holding)
    # تاريخ الشراء هو زرار البطاقة، والاتنين التانيين نصوص في البطاقات.
    assert at.button(key="sec_purchase_open").label == purchase.strftime("%d/%m/%Y")
    body = _cards(at)
    assert today.strftime("%d/%m/%Y") in body
    assert (purchase + timedelta(days=tenor)).strftime("%d/%m/%Y") in body


def test_the_purchase_card_is_a_button_until_it_is_tapped():
    at = _run()
    # البطاقة زرار شكله تاريخ، ومفيش حقل تاريخ ظاهر قبل ما يتفتح.
    assert at.button(key="sec_purchase_open").label == (
        _today() - timedelta(days=30)
    ).strftime("%d/%m/%Y")
    assert len(at.date_input) == 0


def test_tapping_the_card_opens_the_picker_in_place():
    at = _run()
    at.button(key="sec_purchase_open").click().run(timeout=60)
    assert not at.exception
    assert len(at.date_input) == 1
    assert at.date_input(key="sec_purchase_date").value == _today() - timedelta(days=30)


def test_changing_the_purchase_date_moves_the_sale_and_the_maturity():
    at = _run()
    at.button(key="sec_purchase_open").click().run(timeout=60)
    chosen = _today() - timedelta(days=60)
    at.date_input(key="sec_purchase_date").set_value(chosen).run(timeout=60)
    assert not at.exception
    body = _cards(at)
    assert (chosen + timedelta(days=30)).strftime("%d/%m/%Y") in body
    assert (chosen + timedelta(days=91)).strftime("%d/%m/%Y") in body
    # بعد ما اختار، البطاقة رجعت تعرض تاريخ مش حقل مفتوح.
    assert len(at.date_input) == 0
    assert at.button(key="sec_purchase_open").label == chosen.strftime("%d/%m/%Y")


def test_a_purchase_date_in_the_future_is_refused_and_the_button_is_disabled():
    at = _run()
    at.button(key="sec_purchase_open").click().run(timeout=60)
    future = _today() + timedelta(days=13)
    at.date_input(key="sec_purchase_date").set_value(future).run(timeout=60)
    assert not at.exception
    errors = "".join(e.value for e in at.error)
    assert "الإذن لسه مجاش" in errors
    assert at.button(key="sec_analyze").disabled is True


def test_a_purchase_date_today_is_allowed():
    at = _run()
    at.button(key="sec_purchase_open").click().run(timeout=60)
    at.date_input(key="sec_purchase_date").set_value(_today()).run(timeout=60)
    assert not at.exception
    assert "الإذن لسه مجاش" not in "".join(e.value for e in at.error)
    assert at.button(key="sec_analyze").disabled is False
