"""البند ٢٦: dry-run تنبيهات الاستحقاق ما يطبعش مبالغ في لوج Actions.

اللوج في ريبو عام متاح لأي حد، والنص اللي كان بيتطبع في dry-run فيه القيمة
الاسمية والضريبة المتوقعة والصافي المتوقع. اللي لازم يطلع: عدد التنبيهات لكل
مرحلة واسم الجدول بس.
"""

import importlib.util
import os
from datetime import date

from sqlalchemy import create_engine

import ledger


def _load_script():
    path = os.path.join(
        os.path.dirname(__file__), "..", "scripts", "ledger_maturity_alert.py"
    )
    spec = importlib.util.spec_from_file_location("lma", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _store():
    return ledger.LedgerStore(engine=create_engine("sqlite://"))


def _bill(store, maturity):
    return store.add(
        dict(
            created_on=date(2026, 1, 1),
            yield_rate=26.0,
            tenor_days=91,
            tax_rate=20.0,
            face_value=250000.0,
            purchase_price=242500.0,
            gross_return=7500.0,
            tax_amount=1500.0,
            issue_date=date(2026, 1, 1),
            maturity_date=maturity,
        )
    )


def test_dry_run_prints_counts_and_the_table_but_no_amounts(capsys):
    m = _load_script()
    store = _store()
    _bill(store, date(2026, 12, 10))
    rows = store.list_all()

    assert (
        m.run(date(2026, 12, 10), rows, False, sender=lambda t: True, store=store) == 1
    )
    out = capsys.readouterr().out

    # العدد واسم الجدول: موجودين
    assert "[dry-run]" in out
    assert "tbill_purchases" in out
    assert "1 alert(s) due" in out
    # المبالغ: مش موجودة بأي صيغة (250,000 / 250000 / 1,500 / 1500 ...)
    assert "جنيه" not in out
    assert "250,000" not in out and "250000" not in out
    assert "1,500" not in out and "1500" not in out
    # ولا نص التنبيه نفسه
    assert "القيمة الاسمية" not in out and "الضريبة المتوقعة" not in out
    assert "الصافي المتوقع" not in out


def test_dry_run_reports_one_count_per_stage(capsys):
    m = _load_script()
    store = _store()
    _bill(store, date(2026, 12, 10))  # يوم الاستحقاق
    _bill(store, date(2026, 12, 11))  # بكرة
    rows = store.list_all()

    assert (
        m.run(date(2026, 12, 10), rows, False, sender=lambda t: True, store=store) == 2
    )
    out = capsys.readouterr().out
    assert "[dry-run] stage 1: 1" in out
    assert "[dry-run] stage 2: 1" in out
    assert "جنيه" not in out


def test_a_real_send_still_carries_the_amounts(capsys):
    """الإرسال الفعلي على تليجرام لازم يفضل زي ما هو: المبالغ جزء من الرسالة."""
    m = _load_script()
    store = _store()
    _bill(store, date(2026, 12, 10))
    sent = []

    assert (
        m.run(
            date(2026, 12, 10),
            store.list_all(),
            True,
            sender=lambda t: sent.append(t) or True,
            store=store,
        )
        == 1
    )
    assert len(sent) == 1
    assert "القيمة الاسمية" in sent[0] and "250,000.00" in sent[0]


def test_maturity_alerts_switched_off_send_nothing_and_mark_nothing(capsys):
    """لو صاحب الحساب قافل تنبيهات الاستحقاق، مفيش رسالة ومفيش علامة إن حاجة اتبعتت."""
    m = _load_script()
    store = _store()
    _bill(store, date(2026, 12, 10))
    sent = []

    assert (
        m.run(
            date(2026, 12, 10),
            store.list_all(),
            True,
            sender=lambda t: sent.append(t) or True,
            store=store,
            prefs={"market": True, "maturity": False},
        )
        == 0
    )
    assert sent == []
    assert "switched off" in capsys.readouterr().out
    # ولا علامة إن تنبيه اتبعت: لو فتحها بعدين يوصله التنبيه المستحق
    assert (store.list_all()[0]["alert_stage"] or 0) == 0
