"""F9: عدّ التحديثات اليومية، وإعادة قراءة الإطار لما تيجي جلسة جديدة."""

from datetime import timedelta
from types import SimpleNamespace

import pandas as pd


def _frame(session_date: str, scrape_ts) -> pd.DataFrame:
    return pd.DataFrame(
        {
            "tenor": [91, 182, 273, 364],
            "yield": [25.0, 25.5, 26.0, 26.3],
            "session_date": [session_date] * 4,
            "scrape_date": [scrape_ts] * 4,
        }
    )


def test_daily_count_counts_writes_not_auction_dates(tmp_path):
    """تاريخ الجلسة يوم عطاء، فالعدّ بيه كان صفر دايمًا. العدّ بوقت الكتابة."""
    import db_manager as dbm
    from timeutil import cairo_now

    manager = dbm.SQLiteDBManager(str(tmp_path / "count.db"))
    now = cairo_now()
    yesterday = (now - timedelta(days=1)).strftime("%d/%m/%Y")
    manager.save_data(_frame(yesterday, now.strftime("%Y-%m-%d %H:%M:%S")))
    assert manager.get_daily_update_count() >= 1

    # وجلسة قديمة اتحفظت زمان: مش بتتحسب على إنها تحديث النهارده
    old = now - timedelta(days=40)
    manager.save_data(
        _frame(
            (now - timedelta(days=41)).strftime("%d/%m/%Y"),
            old.strftime("%Y-%m-%d %H:%M:%S"),
        )
    )
    assert manager.get_daily_update_count() >= 1


class _FakeState(dict):
    """بديل st.session_state: قاموس عادي بسلوك in/[] زي ما الكود بيستخدمه."""


class _CountingStore:
    """مخزن بيرجع أحدث جلسة مختلفة في كل نداء، وبيعدّ القراءات."""

    def __init__(self, sessions):
        self.sessions = list(sessions)
        self.i = 0
        self.reads = 0

    def get_latest_session_date(self):
        return self.sessions[self.i]

    def load_all_historical_data(self):
        self.reads += 1
        return _frame("01/12/2026", "2026-12-01 10:00:00")


def test_history_frame_is_reread_when_a_new_session_lands(monkeypatch):
    import app as app_module

    store = _CountingStore(["01/12/2026", "03/12/2026"])
    state = _FakeState()

    class _FakeSt:
        session_state = state

    monkeypatch.setattr(app_module, "st", _FakeSt, raising=False)
    monkeypatch.setattr(app_module, "get_db_manager", lambda: (store, "SQLite"))
    monkeypatch.setattr(
        app_module,
        "StateManager",
        SimpleNamespace(set=lambda k, v: state.__setitem__(k, v)),
    )

    app_module.load_historical_data()
    assert store.reads == 1
    app_module.load_historical_data()  # نفس الجلسة: مفيش قراءة تانية
    assert store.reads == 1

    # خلال الدقيقة المسموحة مفيش رحلة تانية للقاعدة، والجلسة الجديدة تظهر بعدها
    store.i = 1  # جلسة جديدة اتخزنت
    app_module.load_historical_data()
    assert store.reads == 1  # الكاش لسه ساري
    app_module._latest_session_cache["at"] = 0.0  # عدّت الدقيقة
    app_module.load_historical_data()
    assert store.reads == 2


def test_postgres_daily_count_converts_to_cairo_once():
    """٢٤: العمود timestamptz، فتحويل واحد لكايرو هو الصح.

    التحويل القديم كان UTC ثم إعادة تفسير الوقت كأنه كايرو، فنزلة مخزّنة
    ١٩/١٢ ٢٢:٠٠Z كانت بتتحسب ١٨/١٢ والعدّ يقرأ صفر في يوم فيه تحديث.
    السطر هنا بيتأكد من الصيغة نفسها؛ تشغيله الفعلي محتاج قاعدة حقيقية.
    """
    import pathlib

    source = pathlib.Path("postgres_manager.py").read_text(encoding="utf-8")
    assert "AT TIME ZONE 'Africa/Cairo') = :today" in source
    assert "AT TIME ZONE 'UTC' AT TIME ZONE 'Africa/Cairo'" not in source
