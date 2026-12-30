"""تعدد الحسابات في التنبيهات: كل حساب بياخد تنبيهاته على محادثته، وبس.

الملف ده بيغطي ثلاث حاجات:
1. قائمة المستلمين: استعلام واحد، والحسابات اللي مالهاش محادثة أو موقوفة مستبعدة،
   ومسار قديم (من غير جدول accounts) بيرجع المحادثة الواحدة زي الأول.
2. تنبيهات الاستحقاق: رسالة كل حساب بتتبني من دفاتره هو بس، وفشل حساب مايوقفش
   الباقي ومايتعلمش "اتبعت" فيتعاد.
3. تنبيهات العائد: مفتاح منع التكرار بقى لكل حساب، ومفتاح صاحب البرنامج زي ما هو
   بالحرف، وفشل الإرسال لحساب مايمنعش الباقي.

كل الإرسال هنا وهمي: توكن ومحادثات وهمية، ومفيش شبكة ولا قاعدة حقيقية.
"""

from datetime import date

import pytest
from sqlalchemy import create_engine, text

import alert_fanout
import update_data as U
from tests import support

ADMIN = "11111111-1111-1111-1111-111111111111"
CUSTOMER = "22222222-2222-2222-2222-222222222222"
SECOND = "33333333-3333-3333-3333-333333333333"


def _accounts_engine(*rows, gate="1"):
    """جدول accounts بأعمدة الإنتاج اللي التنبيهات بتقراها، وجدول app_settings.

    البوابة مفتوحة افتراضيًا هنا لأن معظم الاختبارات بتتكلم عن تعدد الحسابات شغال.
    اختبارات البوابة المقفولة بتبنيها بـ gate="0" أو من غير الجدول خالص.
    """
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        if gate is not None:
            conn.execute(
                text(
                    "create table app_settings (key text primary key, value text not null)"
                )
            )
            conn.execute(
                text(
                    "insert into app_settings (key, value) values ('multi_account_enabled', :v)"
                ),
                {"v": gate},
            )
        conn.execute(
            text(
                "create table accounts (id varchar(36) primary key, google_sub text,"
                " email text, name text, state text, is_admin boolean,"
                " telegram_chat_id text, notify_market boolean, notify_maturity boolean,"
                " created_at timestamp default current_timestamp)"
            )
        )
        for row in rows:
            conn.execute(
                text(
                    "insert into accounts (id, google_sub, email, name, state, is_admin,"
                    " telegram_chat_id, notify_market, notify_maturity)"
                    " values (:id, :id, :id, :id, :state, :is_admin, :chat, :market, :maturity)"
                ),
                row,
            )
    return engine


def _row(
    account_id, chat="-100", state="active", admin=False, market=True, maturity=True
):
    return {
        "id": account_id,
        "state": state,
        "is_admin": admin,
        "chat": chat,
        "market": market,
        "maturity": maturity,
    }


# ---------------------------------------------------------------- المستلمون


def test_recipients_are_one_query_with_the_admin_first(monkeypatch):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = _accounts_engine(
        _row(CUSTOMER, chat="-200"),
        _row(ADMIN, chat="-100", admin=True),
    )
    people = alert_fanout.recipients(engine)
    assert [p.chat_id for p in people] == ["-100", "-200"]
    assert [p.is_admin for p in people] == [True, False]
    assert people[0].account_id == ADMIN and people[1].account_id == CUSTOMER


def test_accounts_that_cannot_receive_are_left_out(monkeypatch):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = _accounts_engine(
        _row(ADMIN, chat="-100", admin=True),
        _row(CUSTOMER, chat=None),  # مفيش محادثة
        _row(SECOND, chat=""),  # محادثة فاضية
        _row(
            "44444444-4444-4444-4444-444444444444", chat="-400", state="pendingApproval"
        ),
        _row("55555555-5555-5555-5555-555555555555", chat="-500", state="suspended"),
        _row("66666666-6666-6666-6666-666666666666", chat="-600", state="blocked"),
    )
    people = alert_fanout.recipients(engine)
    assert [p.chat_id for p in people] == ["-100"]


def test_a_read_only_account_still_receives(monkeypatch):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = _accounts_engine(_row(CUSTOMER, chat="-200", state="readOnly"))
    assert [p.chat_id for p in alert_fanout.recipients(engine)] == ["-200"]


def test_a_null_preference_reads_as_on(monkeypatch):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = _accounts_engine(_row(CUSTOMER, chat="-200", market=None, maturity=None))
    person = alert_fanout.recipients(engine)[0]
    assert person.notify_market is True and person.notify_maturity is True


def test_no_accounts_table_falls_back_to_the_old_single_chat(monkeypatch):
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "-999")
    engine = create_engine("sqlite://")  # مفيش جدول accounts
    people = alert_fanout.recipients(engine)
    assert [(p.chat_id, p.is_admin, p.account_id) for p in people] == [
        ("-999", True, None)
    ]


def test_no_table_and_no_old_chat_means_nobody(monkeypatch):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    assert alert_fanout.recipients(create_engine("sqlite://")) == []
    assert alert_fanout.recipients(None) == []


def test_an_engine_less_run_uses_the_old_chat(monkeypatch):
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "-999")
    assert [p.chat_id for p in alert_fanout.recipients(None)] == ["-999"]


# ------------------------------------------------------------ منع التكرار


def test_the_admins_key_is_the_old_key_and_a_customers_is_its_own():
    admin = alert_fanout.Recipient(ADMIN, "-100", True, True, True)
    customer = alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)
    other = alert_fanout.Recipient(SECOND, "-300", True, True, False)
    assert alert_fanout.dedupe_key("abc", admin) == "abc"
    key = alert_fanout.dedupe_key("abc", customer)
    # العمود alert_hash VARCHAR(64): المفتاح لازم يدخل فيه، وإلا الإدخال بيفشل
    # على بوستجريس ومنع التكرار مايتسجلش (والتنبيه يتعاد كل تشغيل).
    assert len(key) <= 64
    assert key != "abc"
    assert key != alert_fanout.dedupe_key("abc", other)  # فريد لكل حساب
    assert key == alert_fanout.dedupe_key("abc", customer)  # وثابت لنفس الحساب
    # حساب من غير معرّف (المسار القديم) بياخد المفتاح القديم كمان
    assert (
        alert_fanout.dedupe_key(
            "abc", alert_fanout.Recipient(None, "-9", True, True, True)
        )
        == "abc"
    )


# ------------------------------------------------------- تنبيهات الاستحقاق


class _FakeStore:
    """دفتر حساب واحد: صفوفه وعلامات الإرسال اللي اتكتبت عليه."""

    def __init__(self, rows):
        self.rows = rows
        self.marked = []

    def list_all(self):
        return self.rows

    def mark_alerted(self, row_id, when, stage=2):
        self.marked.append((row_id, when, stage))


def _bill(bill_id, face, maturity):
    return {
        "id": bill_id,
        "no": bill_id,
        "face_value": float(face),
        "yield_rate": 26.0,
        "tenor_days": 91,
        "tax_rate": 20.0,
        "purchase_price": float(face) * 0.97,
        "gross_return": 3000.0,
        "tax_amount": 600.0,
        "issue_date": date(2026, 9, 1),
        "maturity_date": maturity,
        "alerted_on": None,
        "alert_stage": None,
        "deleted_at": None,
    }


def _fan_script():
    import importlib.util
    import os

    path = os.path.join(
        os.path.dirname(__file__), "..", "scripts", "ledger_maturity_alert.py"
    )
    spec = importlib.util.spec_from_file_location("lma_fan", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_each_account_gets_only_its_own_figures():
    m = _fan_script()
    today = date(2026, 12, 1)
    stores = {
        ADMIN: _FakeStore([_bill(1, 100000, date(2026, 12, 2))]),
        CUSTOMER: _FakeStore([_bill(7, 900000, date(2026, 12, 2))]),
    }
    sent = {}
    people = [
        alert_fanout.Recipient(ADMIN, "-100", True, True, True),
        alert_fanout.Recipient(CUSTOMER, "-200", True, True, False),
    ]

    counts = m.fan_out(
        today,
        people,
        True,
        store_for=lambda person: stores[person.account_id],
        sender_for=lambda person: (
            lambda text: sent.setdefault(person.chat_id, []).append(text) or True
        ),
    )

    assert counts == {"due": 2, "failed": 0, "checked": 2, "switched_off": 0}
    admin_text = sent["-100"][0]
    customer_text = sent["-200"][0]
    # مبلغ كل حساب في رسالته، ومش في رسالة التاني
    assert "100,000" in admin_text or "100000" in admin_text
    assert "900,000" not in admin_text and "900000" not in admin_text
    assert "900,000" in customer_text or "900000" in customer_text
    assert "100,000" not in customer_text and "100000" not in customer_text
    # والعلامة اتكتبت على إذن كل حساب في دفتره هو، مش على إذن التاني
    assert stores[ADMIN].marked == [(1, today, 1)]
    assert stores[CUSTOMER].marked == [(7, today, 1)]


def test_a_switched_off_account_is_skipped_without_reading_its_ledger():
    m = _fan_script()
    people = [alert_fanout.Recipient(CUSTOMER, "-200", True, False, False)]
    asked = []

    counts = m.fan_out(
        date(2026, 12, 1),
        people,
        True,
        store_for=lambda person: asked.append(person.account_id) or _FakeStore([]),
        sender_for=lambda person: (lambda text: True),
    )
    assert counts == {"due": 0, "failed": 0, "checked": 0, "switched_off": 1}
    assert asked == []  # مفيش استعلام على دفتره أصلًا


def test_one_account_failing_does_not_stop_the_others_and_is_retried():
    m = _fan_script()
    good = _FakeStore([_bill(7, 900000, date(2026, 12, 2))])
    sent = []

    def store_for(person):
        if person.account_id == ADMIN:
            raise RuntimeError("postgresql://user:SUPERSECRET@host/db failed")
        return good

    counts = m.fan_out(
        date(2026, 12, 1),
        [
            alert_fanout.Recipient(ADMIN, "-100", True, True, True),
            alert_fanout.Recipient(CUSTOMER, "-200", True, True, False),
        ],
        True,
        store_for=store_for,
        sender_for=lambda person: (lambda text: sent.append(person.chat_id) or True),
    )

    assert counts == {"due": 1, "failed": 1, "checked": 2, "switched_off": 0}
    assert sent == ["-200"]  # التاني اتبعت له
    assert good.marked  # واتعلم على دفتره
    assert ADMIN not in str(sent)  # واللي فشل مفيش له إرسال


def test_a_failed_send_leaves_no_mark_so_the_next_run_retries():
    m = _fan_script()
    store = _FakeStore([_bill(7, 900000, date(2026, 12, 2))])
    counts = m.fan_out(
        date(2026, 12, 1),
        [alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)],
        True,
        store_for=lambda person: store,
        sender_for=lambda person: (lambda text: False),
    )
    assert counts["failed"] == 1
    assert store.marked == []


def test_nothing_due_sends_nothing():
    m = _fan_script()
    store = _FakeStore([_bill(7, 900000, date(2027, 6, 2))])
    sent = []
    counts = m.fan_out(
        date(2026, 12, 1),
        [alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)],
        True,
        store_for=lambda person: store,
        sender_for=lambda person: (lambda text: sent.append(text) or True),
    )
    assert counts["due"] == 0 and sent == []


def test_the_dry_run_prints_counts_and_never_sends():
    m = _fan_script()
    store = _FakeStore([_bill(7, 900000, date(2026, 12, 2))])
    sent = []
    counts = m.fan_out(
        date(2026, 12, 1),
        [alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)],
        False,
        store_for=lambda person: store,
        sender_for=lambda person: (lambda text: sent.append(text) or True),
    )
    assert counts["due"] == 1 and sent == [] and store.marked == []


# --------------------------------------------------------- تنبيهات العائد

ALERT = {
    "tenor": "91",
    "latest_date": "2026-12-16",
    "previous_date": "2026-12-13",
    "change_percent": 0.42,
    "direction": "زيادة",
    "latest_yield": 26.3,
    "previous_yield": 25.88,
}


def _manager(tmp_path, engine=None):
    return U.AlertManager(cache_file=tmp_path / "cache.json", engine=engine)


def test_market_dedupe_is_per_account_and_the_admins_key_is_unchanged(
    tmp_path, monkeypatch
):
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = support.ensure_sent_alerts(
        _accounts_engine(
            _row(ADMIN, chat="-100", admin=True), _row(CUSTOMER, chat="-200")
        )
    )
    manager = _manager(tmp_path, engine)
    admin = alert_fanout.Recipient(ADMIN, "-100", True, True, True)
    customer = alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)

    base = manager._generate_hash(ALERT)
    assert manager._key(ALERT) == base
    assert manager._key(ALERT, admin) == base
    assert manager._key(ALERT, customer) == alert_fanout.dedupe_key(base, customer)
    assert len(manager._key(ALERT, customer)) <= 64

    assert manager.is_duplicate(ALERT, admin) is False
    manager.mark_sent(ALERT, admin)
    assert manager.is_duplicate(ALERT, admin) is True
    # حساب تاني لسه ماخدش حاجة، مع إن نفس التنبيه اتبعت للأدمن
    assert manager.is_duplicate(ALERT, customer) is False
    manager.mark_sent(ALERT, customer)
    assert manager.is_duplicate(ALERT, customer) is True

    with engine.connect() as conn:
        keys = {r[0] for r in conn.execute(text("select alert_hash from sent_alerts"))}
    assert keys == {base, alert_fanout.dedupe_key(base, customer)}


def test_a_market_send_goes_to_that_accounts_chat(tmp_path, monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    posted = []

    class _Resp:
        ok = True

    def fake_post(url, json=None, timeout=None):
        posted.append(json)
        return _Resp()

    monkeypatch.setattr(U.HTTP_SESSION, "post", fake_post)
    customer = alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)
    assert U._send_telegram_alert_sync(ALERT, customer) is True
    assert posted == [
        {
            "chat_id": "-200",
            "text": U._generate_telegram_message(ALERT),
            "parse_mode": "HTML",
        }
    ]
    # رسالة السوق مالهاش أي مبلغ
    assert "جنيه" not in posted[0]["text"] and "EGP" not in posted[0]["text"]


def test_a_switched_off_account_is_not_sent_a_market_alert(monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    monkeypatch.setattr(
        U.HTTP_SESSION, "post", lambda *a, **k: pytest.fail("ماكانش المفروض يتبعت")
    )
    customer = alert_fanout.Recipient(CUSTOMER, "-200", False, True, False)
    assert U._send_telegram_alert_sync(ALERT, customer) is False


def test_a_rejected_market_send_returns_false_and_leaves_no_mark(tmp_path, monkeypatch):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    engine = support.ensure_sent_alerts(_accounts_engine(_row(CUSTOMER, chat="-200")))
    manager = _manager(tmp_path, engine)
    customer = alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)

    class _Resp:
        ok = False
        status_code = 403
        text = "Forbidden"

    monkeypatch.setattr(U.HTTP_SESSION, "post", lambda *a, **k: _Resp())
    assert U._send_telegram_alert_sync(ALERT, customer) is False
    assert manager.is_duplicate(ALERT, customer) is False


class _Adapter:
    def __init__(self, engine, alerts):
        self.engine = engine
        self._alerts = alerts

    def check_yield_changes(self, threshold_percent):
        return list(self._alerts)


def test_the_market_loop_reaches_every_account_once_and_stops_on_the_second_run(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    monkeypatch.setenv("ALERTS_ENABLED", "true")
    engine = support.ensure_sent_alerts(
        _accounts_engine(
            _row(ADMIN, chat="-100", admin=True),
            _row(CUSTOMER, chat="-200"),
            _row(SECOND, chat="-300", market=False),
        )
    )
    monkeypatch.setattr(
        U.AlertManager.__init__, "__defaults__", (tmp_path / "c.json", None)
    )

    posted = []

    class _Resp:
        ok = True

    def fake_post(url, json=None, timeout=None):
        posted.append(json["chat_id"])
        return _Resp()

    monkeypatch.setattr(U.HTTP_SESSION, "post", fake_post)
    adapter = _Adapter(engine, [ALERT])

    U._check_and_send_telegram_alerts_blocking(adapter)
    assert sorted(posted) == ["-100", "-200"]  # -300 قافل تنبيهات السوق
    assert "2" in U.ALERT_SUMMARY

    posted.clear()
    U._check_and_send_telegram_alerts_blocking(adapter)
    assert posted == []  # نفس التنبيه مابيتكررش لنفس الحساب


def test_the_market_loop_says_nothing_to_send_when_nobody_is_subscribed(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    monkeypatch.delenv("TELEGRAM_CHAT_ID", raising=False)
    engine = support.ensure_sent_alerts(
        _accounts_engine(_row(CUSTOMER, chat="-200", market=False))
    )
    monkeypatch.setattr(
        U.AlertManager.__init__, "__defaults__", (tmp_path / "c.json", None)
    )
    monkeypatch.setattr(
        U.HTTP_SESSION, "post", lambda *a, **k: pytest.fail("ماكانش المفروض يتبعت")
    )

    U._check_and_send_telegram_alerts_blocking(_Adapter(engine, [ALERT]))
    assert "مفيش" in U.ALERT_SUMMARY


# ------------------------------------------------------- قاعدة حقيقية (RLS)
#
# الاختبارات اللي فوق كلها sqlite: مفيش RLS ومفيش طول عمود. العيبين اللي
# الاختبارين دول بيقفلوهما (مفتاح أطول من العمود، وقراءة accounts تحت السياسة)
# مش بيبانوا على sqlite أصلًا، فإثباتهم لازم قاعدة حقيقية بنفس ترحيلات الإنتاج
# (conftest بينفّذها مرة واحدة على POSTGRES_URI المحلي).


def _pg_uri():
    import os

    import db_access

    uri = os.environ.get("POSTGRES_URI")
    if not uri:
        pytest.skip("POSTGRES_URI مش محلي: اختبار القاعدة الحقيقية بيتخطى")
    return db_access.psycopg2_url(uri)


def _seed_accounts(engine, rows):
    """يزرع حسابات في accounts الحقيقي."""
    with engine.begin() as conn:
        for account_id, chat, admin in rows:
            conn.execute(
                text(
                    "insert into accounts (id, google_sub, email, name, state,"
                    " is_admin, telegram_chat_id)"
                    " values (:id, :id, :id, :id, 'active', :admin, :chat)"
                    " on conflict (id) do update set telegram_chat_id = :chat,"
                    " is_admin = :admin, state = 'active'"
                ),
                {"id": account_id, "admin": admin, "chat": chat},
            )


def _drop_accounts(engine, ids):
    with engine.begin() as conn:
        conn.execute(
            text("delete from accounts where id::text = any(:ids)"),
            {"ids": list(ids)},
        )


def test_a_customer_dedupe_key_fits_the_real_alert_hash_column(tmp_path):
    """العيب ٥: المفتاح القديم ٦٩ حرف في عمود VARCHAR(64) = مفيش منع تكرار.

    الصيغة القديمة `{md5}:{uuid}` = 32 + 1 + 36 = 69، فالإدخال كان بيفشل على
    بوستجريس لكل حساب عميل، والتنبيه كان بيتبعت تاني كل تشغيل للأبد.
    """
    engine = create_engine(_pg_uri())
    manager = _manager(tmp_path, engine)
    customer = alert_fanout.Recipient(CUSTOMER, "-200", True, True, False)
    base = manager._generate_hash(ALERT)
    try:
        old_key = f"{base}:{CUSTOMER}"
        assert len(old_key) == 69  # الصيغة القديمة، ولذلك كانت بتترفض
        key = manager._key(ALERT, customer)
        assert len(key) <= 64

        manager.mark_sent(ALERT, customer)
        with engine.connect() as conn:
            stored = conn.execute(
                text("select alert_hash from sent_alerts where alert_hash = :h"),
                {"h": key},
            ).scalar()
        assert stored == key
        assert manager.is_duplicate(ALERT, customer) is True
        # والمفتاح القديم فعلًا مش داخل العمود
        with pytest.raises(Exception):
            with engine.begin() as conn:
                conn.execute(
                    text(
                        "insert into sent_alerts (alert_hash, sent_at)"
                        " values (:h, :t)"
                    ),
                    {"h": old_key, "t": "x"},
                )
    finally:
        with engine.begin() as conn:
            conn.execute(
                text("delete from sent_alerts where alert_hash like :p"),
                {"p": f"%{base}%"},
            )
        engine.dispose()


def test_the_recipient_list_is_read_past_the_account_policy():
    """العيب ٦: قراءة accounts من محرك الموقع بترجع صف واحد تحت RLS.

    `accounts_py` بتدي bills_py صف الحساب اللي app.account_id بيقول عليه وبس.
    الدالة alert_recipients() (ترحيل 041) بتقرا بصلاحية المالك، فبترجع كل حساب
    عنده محادثة - وده اللي بيخلي تنبيهات العملاء توصل.
    """
    from sqlalchemy import event

    uri = _pg_uri()
    owner = create_engine(uri)
    ids = (ADMIN, CUSTOMER)
    _seed_accounts(owner, [(ADMIN, "-100", True), (CUSTOMER, "-200", False)])
    with owner.begin() as conn:
        # البوابة مفتوحة: الاختبار ده عن قراءة الحسابات تحت RLS، مش عن البوابة (البند 7).
        conn.execute(
            text(
                "insert into app_settings (key, value) values ('multi_account_enabled', '1')"
                " on conflict (key) do update set value = '1'"
            )
        )

    site = create_engine(uri)

    @event.listens_for(site, "connect")
    def _act_as_the_site_role(dbapi_connection, _record):
        cursor = dbapi_connection.cursor()
        try:
            # نفس دور الموقع في الإنتاج: خاضع لـ RLS
            cursor.execute("set role bills_py")
            cursor.execute("select set_config('app.account_id', %s, false)", (ADMIN,))
            dbapi_connection.commit()
        finally:
            cursor.close()

    try:
        # الدور نفسه مابيشوفش غير صفه (وده اللي كان بيمنع التنبيهات)
        with site.connect() as conn:
            direct = conn.execute(text("select count(*) from accounts")).scalar()
        assert direct == 1

        people = alert_fanout.recipients(site)
        assert [p.chat_id for p in people] == ["-100", "-200"]
        assert [p.account_id for p in people] == [ADMIN, CUSTOMER]
    finally:
        _drop_accounts(owner, ids)
        site.dispose()
        owner.dispose()


def test_a_sale_stores_the_after_tax_cash_not_the_profit():
    """العيب ٤: الشاشة كانت بتكتب الربح (18,400) مكان صافي البيع (495,400).

    مثال صاحب البرنامج: اسمية 500,000 اتشرت بـ477,000 واتبيعت بـ500,000:
    ربح إجمالي 23,000، ضريبة 20% منه 4,600، والكاش قبل الرسوم 495,400.
    """
    from types import SimpleNamespace

    from ui.portfolio import sale_fields

    result = SimpleNamespace(
        sale_price=500_000.0,
        tax_amount=4_600.0,
        net_profit=18_400.0,
        # عمولة البيع (053): حاسبة السوق الثانوي بترجعها، والبيع بيسجلها على الإذن
        # عشان ربح الإذن المباع ما يبقاش أعلى من الحقيقة بنفس العمولة.
        sale_fee=12.5,
    )
    fields = sale_fields(result)
    assert fields["sale_price"] == 500_000.0
    assert fields["sale_tax"] == 4_600.0
    # الكاش بعد الضريبة، مش الربح اللي كان بيتكتب قبل كده
    assert fields["sale_net"] == 495_400.0
    assert fields["sale_net"] != 18_400.0
    # والعمولة بتتسجل لوحدها، مش مدموجة في الصافي
    assert fields["sale_fee"] == 12.5


# ---------------------------------------------------------------------------
# البند 7: البوابة المقفولة بتقفل تنبيهات العملاء كمان
# ---------------------------------------------------------------------------


def test_a_closed_gate_leaves_only_the_owner_on_the_recipient_list():
    engine = _accounts_engine(
        _row(ADMIN, chat="-100", admin=True),
        _row(CUSTOMER, chat="-200"),
        gate="0",
    )
    people = alert_fanout.recipients(engine)
    assert [p.chat_id for p in people] == ["-100"]
    assert all(p.is_admin for p in people)


def test_an_open_gate_still_reaches_every_customer():
    engine = _accounts_engine(
        _row(ADMIN, chat="-100", admin=True),
        _row(CUSTOMER, chat="-200"),
        gate="1",
    )
    assert [p.chat_id for p in alert_fanout.recipients(engine)] == ["-100", "-200"]


def test_a_database_without_the_gate_table_is_treated_as_closed():
    """قاعدة قديمة من غير app_settings: البوابة مقفولة، والتنبيه لصاحب البرنامج بس."""
    engine = _accounts_engine(
        _row(ADMIN, chat="-100", admin=True),
        _row(CUSTOMER, chat="-200"),
        gate=None,
    )
    assert [p.chat_id for p in alert_fanout.recipients(engine)] == ["-100"]


def test_a_closed_gate_falls_back_to_the_env_chat_when_there_is_no_admin_row(
    monkeypatch,
):
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "-999")
    engine = _accounts_engine(_row(CUSTOMER, chat="-200"), gate="0")
    assert [p.chat_id for p in alert_fanout.recipients(engine)] == ["-999"]


def test_the_centre_row_is_stamped_with_the_auction_date(tmp_path, monkeypatch):
    """مركز التنبيهات بياخد تاريخ العطاء، مش تاريخ التشغيل.

    التنبيه بيفضل "حالي" لحد ما يجي عطاء أحدث لنفس الأجل، فصف اتكتب يوم 30/12
    لعطاء 24/12 كان بيقرا في التطبيق 30/12/2026 - أربع صفوف عملت كده بالظبط.
    """
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    monkeypatch.setenv("ALERTS_ENABLED", "true")
    engine = support.ensure_sent_alerts(
        _accounts_engine(_row(ADMIN, chat="-100", admin=True))
    )
    monkeypatch.setattr(
        U.AlertManager.__init__, "__defaults__", (tmp_path / "c.json", None)
    )
    monkeypatch.setattr(
        U.HTTP_SESSION, "post", lambda *a, **k: type("R", (), {"ok": True})()
    )

    written = []
    monkeypatch.setattr(
        alert_fanout,
        "write_notification",
        lambda *a, **k: written.append(k) or True,
    )

    U._check_and_send_telegram_alerts_blocking(_Adapter(engine, [ALERT]))

    assert len(written) == 1
    assert written[0]["created_at"] == "2026-12-16"


def test_a_repeat_run_writes_no_centre_row_at_all(tmp_path, monkeypatch):
    """التشغيل التاني مابيكتبش صف تاني ولا بيعيد الإرسال.

    الترتيب القديم كان بيكتب الصف الأول وبعدين يسأل "اتبعت قبل كده؟" - فالتنبيه
    القديم اللي مالوش صف في notifications (اتبع قبل ما الكاتب يتعمل) كان بيتكتب
    عليه صف جديد بتاريخ التشغيل.
    """
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "123:DUMMY")
    monkeypatch.setenv("ALERTS_ENABLED", "true")
    engine = support.ensure_sent_alerts(
        _accounts_engine(_row(ADMIN, chat="-100", admin=True))
    )
    monkeypatch.setattr(
        U.AlertManager.__init__, "__defaults__", (tmp_path / "c.json", None)
    )
    monkeypatch.setattr(
        U.HTTP_SESSION, "post", lambda *a, **k: type("R", (), {"ok": True})()
    )

    written = []
    monkeypatch.setattr(
        alert_fanout,
        "write_notification",
        lambda *a, **k: written.append(k) or True,
    )

    U._check_and_send_telegram_alerts_blocking(_Adapter(engine, [ALERT]))
    assert len(written) == 1

    written.clear()
    U._check_and_send_telegram_alerts_blocking(_Adapter(engine, [ALERT]))
    assert written == []


def test_the_telegram_message_names_the_auction_it_is_about():
    """رسالة تيليجرام بتقول أنهي عطاء، مش أنهي يوم اتبعتت فيه."""
    message = U._generate_telegram_message(ALERT)
    assert "16/12/2026" in message
    assert "2026-12-16" not in message
