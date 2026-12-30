"""F-12: the two per-calculation lines in calculations.py are DEBUG, not INFO.

They carry the customer's own figures (the inputs and the resulting net
return). app.py keeps the root logger at WARNING, so at the shipped level
neither prints; these tests pin the level so a later change cannot quietly
put them back on INFO.

Before the fix both tests fail: the lines were logger.info, so a run at INFO
captured them.
"""

import logging

from treasury_core.calculations import calculate_primary_yield
from treasury_core.models import PrimaryYieldInput

LOGGER = "treasury_core.calculations"


def _run():
    return calculate_primary_yield(
        PrimaryYieldInput(
            face_value=500000.0, yield_rate=25.13, tenor=364, tax_rate=20.0
        )
    )


def test_inputs_and_net_return_are_not_logged_at_info(caplog):
    with caplog.at_level(logging.INFO, logger=LOGGER):
        _run()
    leaked = [
        r.getMessage()
        for r in caplog.records
        if r.name == LOGGER and r.levelno >= logging.INFO
    ]
    assert leaked == [], f"figures still logged at INFO: {leaked}"


def test_inputs_and_net_return_are_logged_at_debug(caplog):
    with caplog.at_level(logging.DEBUG, logger=LOGGER):
        _run()
    messages = [
        r.getMessage()
        for r in caplog.records
        if r.name == LOGGER and r.levelno == logging.DEBUG
    ]
    assert any("بدء حساب العائد الأساسي" in m for m in messages), messages
    assert any("صافي الربح" in m for m in messages), messages
