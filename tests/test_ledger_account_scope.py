"""البند ٢٩: الدفتر في بايثون معاه حساب واحد، وكل استعلام محصور عليه.

سايد بايثون بيتصل كمالك الجداول، فالـ RLS اللي بيحمي الـ Worker مش بيحميه: أي
استعلام نسي الفلتر بيعرض صفوف عميل تاني في محفظته. الاختبارات دي بتثبت إن
الفلتر موجود في كل قراءة وكتابة، وإن الغلط بيتوقف بصراحة مش بيعرض الكل.
"""

from datetime import date

import pytest
from sqlalchemy import create_engine, text

import ledger
from tests import support

HIS = "11111111-1111-1111-1111-111111111111"
CUSTOMER = "22222222-2222-2222-2222-222222222222"


def _engine_with_accounts(*, admin: bool = True):
    """sqlite بقاعدة فيها جدول accounts زي الإنتاج، عشان الحل يشتغل زي ما بيشتغل هناك."""
    eng = support.ensure_ledger_schema(create_engine("sqlite://"))
    with eng.begin() as conn:
        conn.execute(
            text(
                "create table accounts (id varchar(36) primary key, google_sub text,"
                " email text, name text, state text, is_admin boolean,"
                " created_at timestamp default current_timestamp)"
            )
        )
        if admin:
            conn.execute(
                text(
                    "insert into accounts (id, google_sub, email, name, state, is_admin)"
                    " values (:id, 'sub-admin', 'owner@example.invalid', 'المالك', 'active', 1)"
                ),
                {"id": HIS},
            )
        conn.execute(
            text(
                "insert into accounts (id, google_sub, email, name, state, is_admin)"
                " values (:id, 'sub-customer', 'c@example.invalid', 'عميل', 'active', 0)"
            ),
            {"id": CUSTOMER},
        )
    return eng


def _bill(store, face=100000.0):
    return store.add(
        dict(
            created_on=date(2026, 1, 1),
            yield_rate=26.0,
            tenor_days=91,
            tax_rate=20.0,
            face_value=face,
            purchase_price=97000.0,
            gross_return=3000.0,
            tax_amount=600.0,
            issue_date=date(2026, 1, 1),
            maturity_date=date(2026, 4, 2),
        )
    )


def test_the_store_resolves_his_admin_account():
    store = ledger.LedgerStore(engine=_engine_with_accounts())
    assert store.account_id == HIS


def test_a_new_bill_carries_his_account_id():
    eng = _engine_with_accounts()
    store = ledger.LedgerStore(engine=eng)
    row_id = _bill(store)
    with eng.connect() as conn:
        owner = conn.execute(
            text("select account_id from tbill_purchases where id = :id"),
            {"id": row_id},
        ).scalar()
    assert owner == HIS


def test_his_reading_never_includes_a_customers_bill():
    eng = _engine_with_accounts()
    store = ledger.LedgerStore(engine=eng)
    _bill(store, 100000.0)
    other = ledger.LedgerStore(engine=eng, account_id=CUSTOMER)
    _bill(other, 500000.0)

    rows = store.list_all()
    assert [r["face_value"] for r in rows] == [100000.0]
    assert all(r["account_id"] == HIS for r in rows)
    strip = store.list_strip_rows(include_amounts=True)
    assert [r["face_value"] for r in strip] == [100000.0]


def test_a_customers_bill_cannot_be_changed_or_deleted_through_his_store():
    eng = _engine_with_accounts()
    store = ledger.LedgerStore(engine=eng)
    other = ledger.LedgerStore(engine=eng, account_id=CUSTOMER)
    his_id = _bill(store, 100000.0)
    their_id = _bill(other, 500000.0)

    # نفس اللي بيحصل لو رقم إذن اتكتب بالغلط: التعديل مالوش أثر، والمسح بيرفض
    # بصوت عالي بدل ما يعدي كأنه نجح.
    # ٢٦: التعديل اللي مش بيلاقي صف بقى يرفض بدل ما يرجع نجاح من غير أثر.
    with pytest.raises(ledger.RowNotFound):
        store.update_row(their_id, {"note": "اتعدل من دفتر تاني"})
    with pytest.raises(ledger.LedgerUnavailable):
        store.delete_row(their_id)

    with eng.connect() as conn:
        row = conn.execute(
            text("select note from tbill_purchases where id = :id"), {"id": their_id}
        ).fetchone()
    assert row is not None, "صف عميل اتمسح من دفتر الأدمن"
    assert row[0] in (None, "")

    # وصفه هو بيتعدل ويتسمح عادي.
    store.update_row(his_id, {"note": "ملاحظة"})
    store.delete_row(his_id)
    assert store.list_all() == []


def test_no_admin_account_is_a_loud_stop_not_a_full_list():
    eng = _engine_with_accounts(admin=False)
    with pytest.raises(ledger.LedgerUnavailable):
        ledger.LedgerStore(engine=eng)


def test_a_schema_without_accounts_can_read_but_not_write():
    """قاعدة قبل المالتي يوزر: مفيش جدول accounts، فالقراءة مش مفلترة (مفيش حساب تاني).

    الإضافة بقت مرفوضة برسالة واضحة: بعد الترحيل account_id مبقاش يقبل NULL،
    فالكتابة من غير حساب مستحيلة، والرسالة بتقول العلاج بدل خطأ القاعدة.
    """
    eng = support.ledger_engine(accounts=False)
    store = ledger.LedgerStore(engine=eng)
    assert store.account_id is None
    assert store.list_all() == []
    with pytest.raises(ledger.LedgerUnavailable) as err:
        _bill(store)
    assert "BILLS_ACCOUNT_ID" in str(err.value)
    assert store.list_all() == []


# ---------------------------------------------------------------------------
# تفضيلات التنبيهات (022): النوعان اللي بيتحكموا فيهما، والباقي دايمًا بيوصل
# ---------------------------------------------------------------------------
def test_prefs_default_to_on_when_the_columns_do_not_exist_yet():
    eng = _engine_with_accounts()
    store = ledger.LedgerStore(engine=eng)
    assert store.notification_prefs() == {"market": True, "maturity": True}


def test_prefs_come_from_the_account_row():
    eng = _engine_with_accounts()
    with eng.begin() as conn:
        conn.execute(
            text(
                "alter table accounts add column notify_market boolean not null default 1"
            )
        )
        conn.execute(
            text(
                "alter table accounts add column notify_maturity boolean not null default 1"
            )
        )
        conn.execute(
            text(
                "update accounts set notify_market = 0, notify_maturity = 1 where id = :id"
            ),
            {"id": HIS},
        )
    store = ledger.LedgerStore(engine=eng)
    assert store.notification_prefs() == {"market": False, "maturity": True}


def test_alert_preference_reads_the_stored_switch():
    eng = _engine_with_accounts()
    with eng.begin() as conn:
        conn.execute(
            text(
                "alter table accounts add column notify_market boolean not null default 1"
            )
        )
        conn.execute(
            text(
                "alter table accounts add column notify_maturity boolean not null default 1"
            )
        )
        conn.execute(
            text("update accounts set notify_market = 0 where id = :id"), {"id": HIS}
        )
    assert ledger.alert_preference("market", engine=eng) is False
    assert ledger.alert_preference("maturity", engine=eng) is True
    # الأنواع اللي مالهاش مفتاح دايمًا بتعدي
    assert ledger.alert_preference("security", engine=eng) is True
    assert ledger.alert_preference("account", engine=eng) is True


def test_alert_preference_is_on_when_it_cannot_be_read():
    """قاعدة من غير أعمدة 022: مفيش مفتاح، فالتنبيه يعدي بدل ما يتبلع."""
    eng = _engine_with_accounts()
    assert ledger.alert_preference("market", engine=eng) is True


def test_yield_alerts_respect_the_market_switch(monkeypatch):
    """تنبيهات العائد في السحب بتسأل التفضيل المخزّن قبل ما تبعت أي حاجة."""
    import update_data as U

    eng = _engine_with_accounts()
    with eng.begin() as conn:
        conn.execute(
            text(
                "alter table accounts add column notify_market boolean not null default 1"
            )
        )
        conn.execute(
            text(
                "alter table accounts add column notify_maturity boolean not null default 1"
            )
        )
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "dummy-token")
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "dummy-chat")
    sent = []
    monkeypatch.setattr(
        U, "_telegram_post", lambda token, chat, text: sent.append(text) or True
    )
    monkeypatch.setattr(U, "_ALARM_ENGINE", eng)
    alert = {
        "tenor": "91",
        "latest_yield": 25.1,
        "previous_yield": 24.9,
        "change_percent": 0.2,
        "direction": "زيادة",
    }

    # مفعّل: بيتبعت زي ما هو
    assert U._send_telegram_alert_sync(alert) is True
    assert len(sent) == 1

    # مقفول من التطبيق: مفيش إرسال، والنتيجة False عشان مايتسجلش "اتبعت"
    with eng.begin() as conn:
        conn.execute(
            text("update accounts set notify_market = 0 where id = :id"), {"id": HIS}
        )
    assert U._send_telegram_alert_sync(alert) is False
    assert len(sent) == 1
