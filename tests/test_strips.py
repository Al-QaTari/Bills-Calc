"""الشريطان المتحركان: الترتيب، الخصوصية (المبالغ مبتوصلش للصفحة وهي مقفولة)، ولون اسم الزر."""

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import event

import ledger
import update_runner
import utils
from tests import support
from ui import strips

SECRET = 987654321.0
SECRET_TXT = ("987654321", "987,654,321", "9.87654321e+08")
TODAY = date(2026, 12, 3)
CAIRO = ZoneInfo("Africa/Cairo")
# الخميس 3/12/2026 الساعة 6 بالليل: آخر عطاء عدّى بالكامل الأحد 29/11
NOW = datetime(2026, 12, 3, 18, 0, tzinfo=CAIRO)
GATE_AT = "2026-12-03T15:00:00+00:00"  # = 5:00 م القاهرة، ساعة قبل NOW


def _row(i, days, **over):
    base = dict(
        id=i,
        face_value=SECRET,
        yield_rate=25.0,
        tenor_days=91,
        tax_rate=20.0,
        purchase_price=SECRET - 1,
        gross_return=SECRET / 10,
        tax_amount=1.0,
        issue_date=TODAY - timedelta(days=10),
        maturity_date=TODAY + timedelta(days=days),
        created_on=TODAY - timedelta(days=10),
        sold_on=None,
        actual_credit_date=None,
        actual_tax_debit=None,
        confirmed_fields="",
    )
    base.update(over)
    return base


# ---------------- الشريط العام ----------------
def _gen(**kw):
    args = dict(
        telegram_state="sent",
        telegram_sent_at="2026-12-03T18:15:00",
        next_auction_day="الأحد",
        next_auction_date="2026-12-06",
        days_to_auction=3,
        db_state="ok",
        db_name="PostgreSQL",
        gate_run_at=GATE_AT,
        gate_decision="skip",
        gate_reason="stored covers the expected auction day",
        last_session_date=TODAY,
        now=NOW,
    )
    args.update(kw)
    return strips.general_items(**args)


def test_telegram_label_shows_date_and_12h_clock():
    # 21:12 UTC = 23:12 القاهرة، الأحد 29-11-2026
    assert (
        strips.telegram_sent_label("2026-11-29T21:12:00")
        == "الأحد \u206629/11/2026\u2069 11:12 م"
    )
    # 00:05 UTC = 02:05 القاهرة (ص)
    assert (
        strips.telegram_sent_label("2026-11-30T00:05:00")
        == "الإثنين \u206630/11/2026\u2069 2:05 ص"
    )
    # 10:00 UTC = 12:00 القاهرة (الظهر = م، والساعة 12 مش 0)
    assert (
        strips.telegram_sent_label("2026-11-30T10:00:00")
        == "الإثنين \u206630/11/2026\u2069 12:00 م"
    )
    # 09:07 UTC = 11:07 القاهرة (ص، من غير صفر زيادة)
    assert (
        strips.telegram_sent_label("2026-11-30T09:07:00")
        == "الإثنين \u206630/11/2026\u2069 11:07 ص"
    )
    assert strips.telegram_sent_label(None) == ""
    assert strips.telegram_sent_label("not-a-date") == ""


def test_general_order_is_telegram_auction_db_gate():
    items = _gen()
    assert [c for c, _ in items] == ["", "b", "", ""]
    assert (
        items[0][1] == "تليجرام: تم إرسال تنبيه الخميس \u206603/12/2026\u2069 8:15 م"
    )  # 18:15 UTC = 20:15 القاهرة
    assert items[1][1] == "العطاء القادم: الأحد 2026-12-06، بعد 3 أيام"
    assert items[2][1] == "قاعدة البيانات: PostgreSQL متصلة"
    assert items[3][1] == "آخر تشغيل: \u206603/12\u2069 · 5:00 م"


def test_db_states_and_colors():
    assert _gen(db_state="fallback", db_name="SQLite")[2] == (
        "a",
        "قاعدة البيانات: SQLite (احتياطية)",
    )
    assert _gen(db_state="bad")[2] == ("r", "قاعدة البيانات: غير متصلة")
    assert not any("قاعدة" in t for _, t in _gen(db_state="unknown"))


def test_stale_item_only_when_true():
    assert not any(
        "آخر تحديث" in t for _, t in _gen(stale_date="2026-12-01", stale_days=2)
    )
    assert not any(
        "آخر تحديث" in t for _, t in _gen(stale_date="2026-11-30", stale_days=3)
    )
    last = _gen(stale_date="2026-11-28", stale_days=5)[-1]
    assert last == (
        "a",
        "آخر تحديث للبيانات: \u20662026-11-28\u2069 (منذ 5 أيام) - تحتاج إلى تحديث شامل",
    )


def test_telegram_states():
    assert _gen(telegram_state="pending")[0] == (
        "a",
        "تليجرام: هناك تغيير في العائد لم يُرسل تنبيهه بعد",
    )
    assert _gen(telegram_state="none")[0][0] == "b"  # مفيش ما يُقال: العنصر مش بيظهر
    assert _gen(telegram_state="sent", telegram_sent_at="garbage")[0][1].startswith(
        "تليجرام: تم إرسال تنبيه"
    )


# ---------------- عنصر «آخر تشغيل» (الزناد) ----------------
def _gate_at(moment, hours_ago):
    return (moment - timedelta(hours=hours_ago)).isoformat()


def test_gate_item_is_normal_when_the_gate_runs_and_the_session_is_current():
    assert strips.pipeline_item(
        gate_run_at=GATE_AT, last_session_date=TODAY, now=NOW
    ) == ("", "آخر تشغيل: \u206603/12\u2069 · 5:00 م")


def test_gate_item_turns_red_after_30_hours_without_a_run():
    fresh = strips.pipeline_item(
        gate_run_at=_gate_at(NOW, 29), last_session_date=TODAY, now=NOW
    )
    assert fresh[0] == ""
    stale = strips.pipeline_item(
        gate_run_at=_gate_at(NOW, 30), last_session_date=TODAY, now=NOW
    )
    assert stale == (
        "r",
        "لا يوجد تشغيل منذ 30 ساعة · تحقّق من cron-job.org",
    )
    # مهما طالت المدة، النص المعتمد واحد: الحقيقة + مكان المتابعة، من غير سبب مخترع
    two_days = strips.pipeline_item(
        gate_run_at=_gate_at(NOW, 46), last_session_date=TODAY, now=NOW
    )
    assert two_days == (
        "r",
        "لا يوجد تشغيل منذ 30 ساعة · تحقّق من cron-job.org",
    )


def test_gate_item_turns_red_when_an_auction_day_passed_without_a_session():
    # السبت 5/12 الضهر: الخميس 3/12 عدّى بالكامل، والبيانات واقفة على الأحد 29/11
    saturday = datetime(2026, 12, 5, 12, 0, tzinfo=CAIRO)
    item = strips.pipeline_item(
        gate_run_at=_gate_at(saturday, 1),
        last_session_date=date(2026, 11, 29),
        now=saturday,
    )
    assert item == (
        "r",
        "لم تُسجَّل جلسة جديدة منذ \u206629/11\u2069",
    )


def test_gate_item_does_not_fire_on_the_auction_day_itself():
    # الخميس 3/12 الساعة 10 بالليل والعطاء لسه ما نزلش: اليوم ما عدّاش، فمفيش حمرة
    thursday_night = datetime(2026, 12, 3, 22, 0, tzinfo=CAIRO)
    item = strips.pipeline_item(
        gate_run_at=_gate_at(thursday_night, 1),
        last_session_date=date(2026, 11, 29),
        now=thursday_night,
    )
    assert item[0] == ""


def test_gate_item_accepts_a_holiday_shifted_auction_once_it_is_stored():
    # العطاء اتأخر من الأحد 6/12 لالاتنين 7/12 واتسجل: الثلاثاء مش خلل
    tuesday = datetime(2026, 12, 8, 9, 0, tzinfo=CAIRO)
    item = strips.pipeline_item(
        gate_run_at=_gate_at(tuesday, 1),
        last_session_date=date(2026, 12, 7),
        now=tuesday,
    )
    assert item[0] == ""


def test_a_skipped_auction_turns_red_and_the_text_shows_the_date():
    # يوم عطاء عدّى من غير جلسة (إجازة أو خلل): بيحمر، والتاريخ في النص بيوضح السبب
    monday = datetime(2026, 12, 7, 22, 0, tzinfo=CAIRO)
    item = strips.pipeline_item(
        gate_run_at=_gate_at(monday, 1),
        last_session_date=date(2026, 12, 3),
        now=monday,
    )
    assert item[0] == "r" and "\u206603/12\u2069" in item[1]


def test_a_failed_run_shows_the_reason_we_know():
    # الفشل بيتسجل بسببه وقت حدوثه، والشريط بيعرضه زي ما هو
    item = strips.pipeline_item(
        gate_run_at=GATE_AT,
        gate_decision="failed",
        gate_reason="فشل تحديث البيانات من موقع البنك المركزي",
        last_session_date=TODAY,
        now=NOW,
    )
    assert item == ("r", "فشل آخر تشغيل: فشل تحديث البيانات من موقع البنك المركزي")


def test_a_failed_run_without_a_recorded_reason_says_so():
    item = strips.pipeline_item(
        gate_run_at=GATE_AT,
        gate_decision="failed",
        gate_reason=None,
        last_session_date=TODAY,
        now=NOW,
    )
    assert item == ("r", "فشل آخر تشغيل: سبب غير مسجّل")


def test_gate_item_without_a_record_is_grey_not_red():
    # أول تشغيلة مجدولة بعد تطبيق التحديث لسه ما جاتش: مفيش حكم، مش إنذار
    assert strips.pipeline_item(gate_run_at=None, last_session_date=TODAY, now=NOW) == (
        "g",
        "لا يوجد تشغيل مسجّل بعد",
    )
    assert (
        strips.pipeline_item(gate_run_at="garbage", last_session_date=TODAY, now=NOW)[0]
        == "g"
    )


def test_gate_item_red_when_no_session_is_stored_at_all():
    item = strips.pipeline_item(gate_run_at=GATE_AT, last_session_date=None, now=NOW)
    assert item == ("r", "لم تُسجَّل جلسة جديدة")


def test_gate_stamp_treats_a_naive_time_as_utc():
    # psycopg2 بيرجع timestamptz واعي، بس لو وصل نص من غير منطقة زمنية فهو UTC
    assert strips.short_stamp("2026-12-03T15:00:00") == "\u206603/12\u2069 · 5:00 م"
    assert strips.short_stamp("2026-12-03T23:05:00+00:00") == (
        "\u206604/12\u2069 · 1:05 ص"
    )
    assert strips.short_stamp(None) == "" and strips.short_stamp("x") == ""


def test_last_passed_auction_day_skips_today():
    assert strips.last_passed_auction_day(date(2026, 12, 3)) == date(2026, 11, 29)
    assert strips.last_passed_auction_day(date(2026, 12, 4)) == date(2026, 12, 3)
    assert strips.last_passed_auction_day(date(2026, 12, 6)) == date(2026, 12, 3)
    assert strips.last_passed_auction_day(date(2026, 12, 7)) == date(2026, 12, 6)


def test_red_gate_item_replaces_the_stale_data_warning():
    # نفس الحقيقة (جلسة ناقصة) مبيتقولهاش مرتين في نفس الشريط
    red = _gen(
        gate_run_at=GATE_AT,
        last_session_date=date(2026, 11, 26),
        stale_date="2026-11-26",
        stale_days=7,
    )
    assert red[-1][0] == "r" and "لم تُسجَّل جلسة جديدة" in red[-1][1]
    assert not any("آخر تحديث" in t for _, t in red)


def test_stale_data_warning_survives_when_the_gate_item_is_not_red():
    green = _gen(stale_date="2026-11-28", stale_days=5)
    assert any("آخر تحديث" in t for _, t in green)


def test_days_phrase():
    assert strips.days_phrase(0) == "اليوم"
    assert strips.days_phrase(1) == "غدًا"
    assert strips.days_phrase(2) == "بعد يومين"
    assert strips.days_phrase(3) == "بعد 3 أيام"
    assert strips.days_phrase(12) == "بعد 12 يومًا"


# ---------------- شريط المحفظة والخصوصية ----------------
def test_locked_never_contains_amounts_even_if_rows_carry_them():
    rows = [_row(1, 45), _row(2, 12), _row(3, 80)]
    items = strips.portfolio_items(rows, TODAY, unlocked=False)
    html = strips.strip_html(items, label="محفظتي")
    assert strips.MASK in html
    for needle in SECRET_TXT + ("987654",):
        assert needle not in html
    assert [t for _, t in items][0].startswith(
        "أذن رقم 2 · القيمة •••••• · يستحق بعد 12 يومًا"
    )


def test_unlocked_shows_value():
    items = strips.portfolio_items([_row(1, 45)], TODAY, unlocked=True)
    assert "987,654,321 جنيه" in items[0][1] and strips.MASK not in items[0][1]


def test_portfolio_rules():
    rows = [_row(i, 10 + i) for i in range(1, 9)]
    rows[0] = _row(1, 5, sold_on=TODAY)  # اتباع: مش مفتوح
    rows.append(
        _row(
            9,
            1,
            actual_credit_date=TODAY,
            actual_tax_debit=1.0,
            confirmed_fields="credit_date,tax",
        )
    )  # نزلت فلوسه
    items = strips.portfolio_items(rows, TODAY, False)
    assert len(items) == 5
    nums = [t.split("·")[0].strip() for _, t in items]
    assert "أذن رقم 1" not in nums and "أذن رقم 9" not in nums
    # رقم العرض بيتحسب من كل الأذون (زي صفحة الدفتر)
    assert nums[0] == "أذن رقم 2"
    assert strips.portfolio_items([], TODAY, False) == []
    assert strips.strip_html([]) == ""


def test_portfolio_dot_colors_and_overdue():
    items = strips.portfolio_items(
        [_row(1, -2), _row(2, 14), _row(3, 15), _row(4, 0)], TODAY, False
    )
    assert items[0] == ("r", "أذن رقم 1 · القيمة •••••• · متأخر يومين")
    assert [c for c, _ in items] == ["r", "a", "a", "g"]
    assert items[1][1].endswith("يستحق اليوم")


def test_strip_html_is_escaped_and_repeated():
    html = strips.strip_html([("a", "<script>x</script>")], general=True)
    assert "<script>" not in html and "&lt;script&gt;" in html
    copies = strips.strip_copies(len("<script>x</script>") + 6)
    assert html.count('class="grp"') == copies
    assert html.count('aria-hidden="true"') == copies - 1
    assert f"copies-{copies}" in html


def test_strip_copies_always_cover_the_widest_screen():
    """اللفة بتزحزح نسخة واحدة، فلازم يفضل بعدها محتوى يغطي الشاشة، وإلا فيه فراغ ونطة."""
    for chars in (20, 40, 60, 90, 120, 160, 200, 260, 320, 400, 600):
        copies = strips.strip_copies(chars)
        assert 2 <= copies <= strips.COPIES_MAX
        est = max(240.0, chars * strips.CHAR_PX)
        if copies < strips.COPIES_MAX:
            assert (copies - 1) * est >= strips.WIDEST_STRIP_PX
    # محتوى طويل: نسختين كفاية
    assert strips.strip_copies(400) == 2
    # محتوى قصير: نسخ أكتر
    assert strips.strip_copies(20) > 2


# ---------------- القراءة الضيقة من القاعدة ----------------
def _store(tmp_path):
    eng = support.ledger_engine(f"sqlite:///{tmp_path / 'l.db'}")
    st = ledger.LedgerStore(engine=eng)
    for d in (45, 12):
        st.add(
            dict(
                created_on=TODAY,
                face_value=SECRET,
                yield_rate=25.0,
                tenor_days=91,
                tax_rate=20.0,
                purchase_price=SECRET - 5,
                gross_return=5.0,
                tax_amount=1.0,
                issue_date=TODAY,
                maturity_date=TODAY + timedelta(days=d),
                actual_tax_debit=777.0,
                note="سري",
            )
        )
    return st, eng


def test_locked_read_never_selects_amount_columns(tmp_path):
    st, eng = _store(tmp_path)
    seen = []
    event.listen(
        eng, "before_cursor_execute", lambda c, cur, stmt, *a: seen.append(stmt)
    )
    rows = st.list_strip_rows(include_amounts=False)
    sql = " ".join(seen).lower()
    for col in (
        "face_value",
        "purchase_price",
        "gross_return",
        "tax_amount",
        "note",
        "yield_rate",
    ):
        assert col not in sql
    assert "face_value" not in rows[0]
    # اللي اتسجل مبلغه مش بيتسرب: بس "معروف" بقيمة بديلة
    assert rows[0]["actual_tax_debit"] == 0.0 and 777.0 not in rows[0].values()
    html = strips.strip_html(strips.portfolio_items(rows, TODAY, False), label="محفظتي")
    for needle in SECRET_TXT + ("777", "سري"):
        assert needle not in html


def test_unlocked_read_includes_face_value(tmp_path):
    st, _ = _store(tmp_path)
    rows = st.list_strip_rows(include_amounts=True)
    assert rows[0]["face_value"] == SECRET


# ---------------- الصفحة: مقفول/مفتوح ----------------
def test_home_page_wiring_uses_unlocked_flag_and_cache_has_no_amounts():
    import inspect

    from ui import home_page

    src = inspect.getsource(home_page)
    assert "ledger_auth.is_authenticated()" in src
    cached = inspect.getsource(home_page._cached_strip_rows.__wrapped__)
    assert "include_amounts=False" in cached
    assert "include_amounts=True" not in cached


def test_login_and_logout_rerun_whole_page(monkeypatch):
    import ledger_auth

    calls = []
    monkeypatch.setattr(ledger_auth.st, "rerun", lambda *a, **k: calls.append((a, k)))
    ledger_auth.rerun_page()
    assert calls == [((), {})]  # من غير scope="fragment"
    import inspect

    assert "rerun_page()" in inspect.getsource(ledger_auth.require_auth)
    from ui import portfolio

    assert "ledger_auth.rerun_page()" in inspect.getsource(portfolio.render_portfolio)


# ---------------- لون اسم الزر ----------------
class _St:
    def __init__(self):
        self.calls = []

    def markdown(self, html, unsafe_allow_html=False):
        self.calls.append(html)


def test_label_color_green_red_none_and_expiry(monkeypatch):
    import time

    fake = _St()
    monkeypatch.setattr(utils, "st", fake)
    now = time.time()
    utils.render_button_result(
        {"key": "update_button_real", "result": "new", "at": now - 3}
    )
    assert (
        "#4ade80" in fake.calls[0]
        and ".st-key-update_button_real button[kind] p" in fake.calls[0]
    )
    assert "animation-delay:-3." in fake.calls[0] and "<script" not in fake.calls[0]
    utils.render_button_result(
        {"key": "update_button_real", "result": "fail", "at": now}
    )
    assert "#f87171" in fake.calls[1]
    n = len(fake.calls)
    utils.render_button_result(
        {"key": "update_button_real", "result": "none", "at": now}
    )
    utils.render_button_result(
        {"key": "update_button_real", "result": "new", "at": now - 16}
    )
    utils.render_button_result(None)
    assert len(fake.calls) == n  # أبيض/منتهي/لا حاجة: مفيش CSS


def test_loading_pulses_label(monkeypatch):
    fake = _St()
    monkeypatch.setattr(utils, "st", fake)
    utils.render_button_spinner("update_button_real")
    assert "bcLblPulse" in fake.calls[0]


# ---------------- علامة النتيجة من update_data ----------------
def test_parse_result():
    assert update_runner.parse_result("x\nBC_RESULT: new_data\n") == "new_data"
    assert update_runner.parse_result("BC_RESULT: no_new_data") == "no_new_data"
    assert update_runner.parse_result("BC_RESULT: failed") == "failed"
    assert update_runner.parse_result("BC_RESULT: weird") is None
    assert (
        update_runner.parse_result("") is None
        and update_runner.parse_result(None) is None
    )


def test_update_data_sets_marker_values():
    import update_data

    class DB:
        def get_latest_session_date(self):
            return None

        def detect_data_gaps(self):
            return []

    for flag, want in ((True, "new_data"), (False, "no_new_data"), (None, "failed")):
        try:
            update_data._process_update_result_blocking(flag, DB())
        except Exception:
            pass
        assert update_data.LAST_RESULT == want


def test_runner_stores_result_from_stdout():
    class P:
        returncode = 0

        def communicate(self, timeout=None):
            return "log\nBC_RESULT: new_data\n", ""

    update_runner._reset_for_tests()
    update_runner._state["status"] = "running"
    update_runner._worker(["x"], 5, popen=lambda *a, **k: P())
    st = update_runner.get_state()
    assert st["status"] == "success" and st["result"] == "new_data"

    class Bad(P):
        returncode = 1

    update_runner._worker(["x"], 5, popen=lambda *a, **k: Bad())
    assert update_runner.get_state()["result"] == "failed"
    update_runner._reset_for_tests()


def test_failed_marker_shows_error_not_success():
    from ui import home_page

    level, text = home_page._update_result_message(
        {"status": "success", "kind": "quick", "result": "failed"}
    )
    assert level == "error" and "لم يكتمل التحديث السريع" in text
    level, _ = home_page._update_result_message(
        {"status": "success", "kind": "quick", "result": "no_new_data"}
    )
    assert level == "success"


# ---------------- كاش حالة تليجرام (5 دقايق) ----------------
def test_telegram_status_cache_ttl_is_five_minutes_and_it_refreshes(monkeypatch):
    import inspect

    from ui import home_page

    # الـ ttl متسجل في الديكوريتور على السطر اللي قبل الدالة
    src = inspect.getsource(home_page)
    i = src.index("def _cached_telegram_status")
    deco = src[src.rindex("@st.cache_data(", 0, i) : i]
    assert "ttl=300" in deco

    monkeypatch.setenv("ALERTS_ENABLED", "true")
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", "dummy")
    monkeypatch.setenv("TELEGRAM_CHAT_ID", "dummy")
    calls = {"n": 0}

    class FakeAdapter:
        engine = None

        def check_yield_changes(self, threshold_percent=0.5):
            calls["n"] += 1
            return []

    home_page._cached_telegram_status.clear()
    first = home_page._cached_telegram_status(FakeAdapter(), "Fake")
    second = home_page._cached_telegram_status(FakeAdapter(), "Fake")
    assert first == second and calls["n"] == 1  # الضربة التانية من الكاش
    # اللي بيحصل بعد ما الـ ttl يخلص: الكاش بيتفرغ فالقراءة تروح للقاعدة تاني
    home_page._cached_telegram_status.clear()
    home_page._cached_telegram_status(FakeAdapter(), "Fake")
    assert calls["n"] == 2


# ---------------------------------------------------------------------------
# دوال التنسيق النصي (نصوص وأرقام وتواريخ) — كلها دوال خالصة بدون I/O
# ---------------------------------------------------------------------------
class TestNumberDateAndUnitText:
    """counted / format_* / isolate_ltr: النص العربي والأرقام والتواريخ."""

    def test_counted_uses_the_arabic_rules_for_every_count(self):
        import utils

        # الصيغة على آخر خانتين (n % 100) مش على الرقم كله: 103 = مئة وثلاثة،
        # والمعدود بيتبع الجزء الأخير، فـ«103 أيام» هي الصح و«103 يومًا» غلط.
        # الحدود دي متثبتة هنا عشان القاعدة ما تتزحلقش تاني.
        assert utils.counted(1, "day") == "1 يوم"
        assert utils.counted(2, "day") == "يومين"  # المثنى
        assert utils.counted(3, "day") == "3 أيام"  # 3–10 جمع
        assert utils.counted(10, "day") == "10 أيام"
        assert utils.counted(11, "day") == "11 يومًا"  # 11–99 مفرد منصوب
        assert utils.counted(91, "day") == "91 يومًا"
        assert utils.counted(99, "day") == "99 يومًا"
        assert utils.counted(100, "day") == "100 يوم"  # الباقي صفر: مفرد
        assert utils.counted(101, "day") == "101 يوم"  # الباقي واحد: مفرد
        assert utils.counted(102, "day") == "102 يومين"  # الباقي اتنين: مثنى
        assert utils.counted(103, "day") == "103 أيام"  # الباقي ٣–١٠: جمع
        assert utils.counted(111, "day") == "111 يومًا"  # الباقي ١١: مفرد منصوب

    def test_counted_covers_every_unit_the_app_prints(self):
        import utils

        assert utils.counted(2, "month") == "شهرين"
        assert utils.counted(12, "month") == "12 شهرًا"
        assert utils.counted(2, "year") == "سنتين"
        assert utils.counted(2, "hour") == "ساعتين"
        assert utils.counted(2, "minute") == "دقيقتين"
        assert utils.counted(2, "bill") == "إذنين"
        assert utils.counted(5, "bill") == "5 أذون"
        assert utils.counted(2, "attempt") == "محاولتين"
        assert utils.counted(2, "alert") == "تنبيهين"
        assert utils.counted(3, "alert") == "3 تنبيهات"

    def test_counted_without_the_number_returns_the_word_only(self):
        import utils

        assert utils.counted(3, "day", with_number=False) == "أيام"
        assert utils.counted(40, "day", with_number=False) == "يومًا"
        assert utils.counted(2, "day", with_number=False) == "يومين"

    def test_zero_count_is_plain_zero_or_the_given_sentence(self):
        import utils

        # خانة جدول أو رقم: صفر صريح
        assert utils.counted(0, "day") == "0"
        assert utils.counted(0, "bill") == "0"
        assert utils.counted(0, "alert", with_number=False, zero="تنبيهات") == "تنبيهات"
        # جملة كاملة: نص بديل بالفصحى
        assert utils.counted(0, "bill", zero="لم يُسجَّل أي إذن") == "لم يُسجَّل أي إذن"

    def test_ledger_report_reads_a_zero_bill_count_as_a_sentence(self):
        import pathlib

        src = pathlib.Path("ui/portfolio.py").read_text(encoding="utf-8")
        assert "counted(rep.count, 'bill', zero='لم يُسجَّل أي إذن')" in src

    def test_counted_formats_thousands_and_ignores_the_sign(self):
        import utils

        # 1,200 = ألف ومئتان: الباقي صفر، فالمعدود مفرد «يوم».
        assert utils.counted(1200, "day") == "1,200 يوم"
        assert utils.counted(-3, "day") == "3 أيام"  # الإشارة تتقال في النص

    def test_dates_are_day_month_year(self):
        from datetime import date, datetime

        import utils

        assert utils.format_date(date(2026, 12, 4)) == "04/12/2026"
        assert utils.format_date(datetime(2026, 1, 3, 9, 5)) == "03/01/2026"
        assert utils.format_date(None) == ""

    def test_time_is_twelve_hour_with_arabic_suffix(self):
        from datetime import datetime

        import utils

        assert utils.format_time(datetime(2026, 12, 4, 0, 7)) == "12:07 ص"
        assert utils.format_time(datetime(2026, 12, 4, 11, 59)) == "11:59 ص"
        assert utils.format_time(datetime(2026, 12, 4, 12, 0)) == "12:00 م"
        assert utils.format_time(datetime(2026, 12, 4, 23, 30)) == "11:30 م"
        assert utils.format_time(None) == ""

    def test_datetime_joins_the_date_and_the_time(self):
        from datetime import datetime

        import utils

        assert (
            utils.format_datetime(datetime(2026, 12, 4, 23, 30)) == "04/12/2026 11:30 م"
        )
        assert utils.format_datetime(None) == ""

    def test_amounts_use_thousands_and_two_decimals(self):
        import utils

        assert utils.format_amount(235332.0439) == "235,332.04"
        assert utils.format_amount(250000) == "250,000.00"
        assert utils.format_amount(0, decimals=0) == "0"
        assert utils.format_percent(4.9861) == "4.99%"

    def test_ltr_isolation_wraps_the_whole_value(self):
        import utils

        wrapped = utils.isolate_ltr("04/12/2026")
        assert wrapped == "\u206604/12/2026\u2069"
        assert wrapped.startswith("\u2066") and wrapped.endswith("\u2069")
