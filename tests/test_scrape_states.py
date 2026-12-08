"""F2: موعد العطاء الفايت، ومطالبة التنبيه الواحدة مهما اشتغلت تشغيلتين مع بعض."""

import threading
from datetime import date, datetime

import pytest

import update_data as ud


def _cairo(dt):
    from timeutil import cairo_now

    return dt.replace(tzinfo=cairo_now().tzinfo)


# ---------------- يوم العطاء الفايت ----------------
def test_the_last_passed_auction_day_comes_from_the_strips_rule():
    from ui.strips import last_passed_auction_day

    # نفس القاعدة اللي الشريط بيستعملها، مفيش نسخة تانية في update_data
    assert last_passed_auction_day(date(2026, 12, 8)) == date(2026, 12, 6)  # ثلاثاء
    assert last_passed_auction_day(date(2026, 12, 7)) == date(2026, 12, 6)  # اثنين
    assert last_passed_auction_day(date(2026, 12, 6)) == date(2026, 12, 3)  # حد نفسه
    assert not hasattr(ud, "_last_auction_day")


def test_a_session_older_than_the_auction_is_enough_to_name_it():
    """قاعدة الشريط: المخزّن أقدم من العطاء = فايت، مش لازم يتطابق معاه."""
    now = _cairo(datetime(2026, 12, 7, 8, 10))  # العطاء الفايت: 06/12
    assert ud.missed_auction_alert(["01/12/2026"], now) == "06/12/2026"
    assert ud.missed_auction_alert(["01/12/2026", "07/12/2026"], now) is None


def test_the_deadline_is_six_in_the_morning_the_day_after():
    assert ud.missed_auction_deadline_passed(_cairo(datetime(2026, 12, 7, 6, 10)))
    assert not ud.missed_auction_deadline_passed(_cairo(datetime(2026, 12, 7, 5, 59)))


def test_a_missed_auction_is_named_once_and_goes_quiet_when_it_arrives():
    now = _cairo(datetime(2026, 12, 7, 8, 10))
    assert ud.missed_auction_alert(["03/12/2026"], now) == "06/12/2026"
    assert ud.missed_auction_alert(["03/12/2026", "06/12/2026"], now) is None
    # قبل الموعد: مفيش تنبيه حتى لو الجلسة ناقصة
    assert (
        ud.missed_auction_alert(["03/12/2026"], _cairo(datetime(2026, 12, 7, 5, 0)))
        is None
    )


# ---------------- المطالبة الواحدة ----------------
@pytest.fixture()
def alarm_engine(tmp_path, monkeypatch):
    from sqlalchemy import create_engine, text

    engine = create_engine(
        f"sqlite:///{tmp_path / 'claims.db'}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE sent_alerts (alert_hash VARCHAR(64) PRIMARY KEY, "
                "sent_at VARCHAR(40))"
            )
        )
    monkeypatch.setattr(ud, "_ALARM_ENGINE", engine)
    return engine


def test_two_racing_ticks_claim_the_same_alert_once(alarm_engine):
    results = []
    barrier = threading.Barrier(2)

    def attempt():
        barrier.wait()
        results.append(ud.claim_alert_key("layout_changed:2026-12-08"))

    threads = [threading.Thread(target=attempt) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert sorted(results) == [False, True]  # واحد بس كسب المطالبة
    # ومحاولة تالتة بعدهم برضه مابتكسبش
    assert ud.claim_alert_key("layout_changed:2026-12-08") is False


def test_a_different_auction_gets_its_own_claim(alarm_engine):
    assert ud.claim_alert_key("missed_auction:06/12/2026") is True
    assert ud.claim_alert_key("missed_auction:03/12/2026") is True  # عطاء تاني
    assert ud.claim_alert_key("missed_auction:06/12/2026") is False  # نفسه


# ---------------- الحالات التلاتة في مسار المعالجة ----------------
class _Adapter:
    def __init__(self, latest="06/12/2026"):
        self.latest = latest

    def get_latest_session_date(self):
        return self.latest

    def detect_data_gaps(self):
        return []


def _isolate(monkeypatch, posts):
    monkeypatch.setattr(ud, "_post_alarm_text", lambda text: posts.append(text) or True)
    monkeypatch.setattr(
        ud, "_check_and_send_telegram_alerts_blocking", lambda *a, **k: None
    )
    monkeypatch.setattr(ud, "_check_missed_auction", lambda *a, **k: None)
    monkeypatch.setattr(ud, "_send_alert", lambda *a, **k: None)


def test_a_loading_page_is_silent(alarm_engine, monkeypatch):
    posts = []
    _isolate(monkeypatch, posts)
    ud._process_update_result_blocking(
        {"state": "NOT_PUBLISHED", "reason": "مفيش صفوف بعد"}, _Adapter()
    )
    assert posts == []  # ولا رسالة
    assert ud.LAST_RESULT == "no_new_data"


def test_a_changed_layout_alerts_once_and_keeps_the_run_green(
    alarm_engine, monkeypatch
):
    posts = []
    _isolate(monkeypatch, posts)
    payload = {"state": "LAYOUT_CHANGED", "reason": "رؤوس الأعمدة بقت نصوص"}
    ud._process_update_result_blocking(payload, _Adapter())  # مش بيرمي استثناء
    assert len(posts) == 1
    assert "رؤوس الأعمدة بقت نصوص" in posts[0]  # الرسالة فيها الدليل
    assert ud.LAST_RESULT == "layout_changed"

    # نفس اليوم تاني: مفيش رسالة تانية (المطالبة اليومية)
    ud._process_update_result_blocking(payload, _Adapter())
    assert len(posts) == 1


# ---------------- التنبيه المباشر على تغيّر الشكل ----------------
def test_layout_change_alerts_once_per_day_with_the_reason(alarm_engine, monkeypatch):
    posts = []
    monkeypatch.setattr(ud, "_post_alarm_text", lambda text: posts.append(text) or True)
    ud._handle_layout_changed("رؤوس الأعمدة بقت نصوص")
    ud._handle_layout_changed("رؤوس الأعمدة بقت نصوص برضه")
    assert len(posts) == 1  # يوم واحد = رسالة واحدة
    assert "رؤوس الأعمدة بقت نصوص" in posts[0]


# ---------------- قراءة رؤوس الجدول th أو td ----------------
def _table_html(header_tag):
    cells = "".join(
        f"<{header_tag}>{c}</{header_tag}>" for c in ("البيان", 91, 182, 273, 364)
    )
    row = "<td>تاريخ الجلسة</td>" + "<td>03/12/2026</td>" * 4
    return f"<h2>النتائج</h2><table><tr>{cells}</tr><tr>{row}</tr></table>"


def test_a_th_header_table_is_readable():
    import cbe_scraper as cs

    assert cs.classify_results_page(_table_html("th"))[0] == cs.SCRAPE_READABLE


def test_a_td_header_table_is_readable_too():
    """مش مضمون إن الصفحة هتفضل th: لو بقت td، ده مش «شكل اتغير»."""
    import cbe_scraper as cs

    assert cs.classify_results_page(_table_html("td"))[0] == cs.SCRAPE_READABLE


def test_a_td_header_table_without_rows_is_not_published():
    import cbe_scraper as cs

    cells = "".join(f"<td>{c}</td>" for c in ("البيان", 91, 182, 273, 364))
    html = f"<h2>النتائج</h2><table><tr>{cells}</tr></table>"
    assert cs.classify_results_page(html)[0] == cs.SCRAPE_NOT_PUBLISHED


def test_one_parse_serves_both_the_classifier_and_the_parser(monkeypatch):
    """الصفحة بتتحلل مرة واحدة، مش مرة للتصنيف ومرة للتحليل."""
    import cbe_scraper as cs

    path = "tests/fixtures/cbe_layout_changed.html"
    with open(path, encoding="utf-8") as f:
        html = f.read()

    soup = cs._build_soup(html)
    calls = []
    real = cs.BeautifulSoup

    def counting(*a, **k):
        calls.append(1)
        return real(*a, **k)

    monkeypatch.setattr(cs, "BeautifulSoup", counting)
    cs.classify_results_page(html, soup=soup)
    cs.CbeScraper._parse_cbe_html(object(), html, soup=soup)
    assert calls == []
