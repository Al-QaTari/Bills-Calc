"""اختبارات إعادة تصميم لوحة الإدارة.

- تبويب تليجرام مابيعرضش عدّاد للتنبيهات المسجلة: الجدول سجل إرسال ومنع
  تكرار، مش تنبيهات مستنية توصل، وعرض رقمه كان بيوحي بغير كده.
- زرار مسح الذاكرة المؤقتة بيظهر بس لما يكون الملف المحلي فيه حاجة تتشال.
- مسح الذاكرة المؤقتة بيمسح الملف المحلي بس ويرجّع عدد اللي اتشال؛
  صفوف sent_alerts سجل إرسال ومنع تكرار، ومابتتمسحش.
- أيقونة الهيدر بتترسم مرة واحدة (مش جوّه نص العنوان كمان).
"""

import json
import os
import re

import secret_admin_panel as sap

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _read(rel):
    with open(os.path.join(ROOT, rel), encoding="utf-8") as f:
        return f.read()


class _FakeResult:
    def __init__(self, value):
        self._value = value

    def scalar(self):
        return self._value

    def first(self):
        return None


class _FakeConn:
    def __init__(self, engine):
        self._engine = engine

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def execute(self, statement, params=None):
        self._engine.statements.append(str(statement))
        if "count(*)" in str(statement).lower():
            return _FakeResult(self._engine.rows)
        return _FakeResult(None)


class _FakeEngine:
    """محرّك وهمي بيسجّل كل جملة SQL بتمر عليه."""

    def __init__(self, rows=0):
        self.rows = rows
        self.statements = []

    def connect(self):
        return _FakeConn(self)

    def begin(self):
        return _FakeConn(self)


def _manager(tmp_path, monkeypatch, engine=None, alerts=None):
    cache_file = tmp_path / "sent_alerts_cache.json"
    monkeypatch.setattr(sap, "ALERT_CACHE_FILE", str(cache_file))
    if alerts is not None:
        cache_file.write_text(
            json.dumps({"alerts": alerts, "last_cleanup": "2026-12-09T00:00:00"}),
            encoding="utf-8",
        )
    return sap.AlertManager(engine=engine)


def test_stored_alerts_count_comes_from_the_database(tmp_path, monkeypatch):
    engine = _FakeEngine(rows=42)
    manager = _manager(tmp_path, monkeypatch, engine=engine, alerts={"a": {}})
    assert manager.get_stats()["total_alerts"] == 42
    assert any("count(*)" in statement.lower() for statement in engine.statements)


def test_stored_alerts_count_falls_back_to_the_local_cache(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch, alerts={"a": {}, "b": {}})
    assert manager.get_stats()["total_alerts"] == 2


def test_clear_cache_counts_local_entries_and_never_deletes_alerts(
    tmp_path, monkeypatch
):
    engine = _FakeEngine(rows=7)
    manager = _manager(tmp_path, monkeypatch, engine=engine, alerts={"a": {}, "b": {}})

    assert manager.clear_cache() == 2
    assert not os.path.exists(sap.ALERT_CACHE_FILE)
    # القاعدة مااتلمستش: مفيش DELETE ولا UPDATE على جدول التنبيهات
    joined = " ".join(engine.statements).upper()
    assert "DELETE" not in joined
    assert "UPDATE" not in joined
    # والعدّاد بعد المسح لسه بيقرا من القاعدة زي ما هي
    assert manager.get_stats()["total_alerts"] == 7


def test_clear_cache_without_a_file_returns_zero(tmp_path, monkeypatch):
    manager = _manager(tmp_path, monkeypatch)
    assert manager.clear_cache() == 0


def test_no_delete_statement_for_sent_alerts_in_the_panel():
    source = _read("secret_admin_panel.py").upper()
    assert "DELETE FROM SENT_ALERTS" not in source
    assert "TRUNCATE" not in source


def test_header_titles_do_not_repeat_the_icon():
    source = _read("secret_admin_panel.py")
    titles = re.findall(r'self\.ui\.render_header\(\s*"([^"]+)"', source)
    assert titles, "المفروض كل تبويب بيعرض هيدر"
    for title in titles:
        assert not re.search(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]", title), title


def test_clear_cache_label_keeps_the_word_temporary():
    """نص زر المسح لازم يفضل بيقول «مؤقتة»، لأن ده اللي بيخلي التسمية صادقة."""
    source = _read("secret_admin_panel.py")
    match = re.search(
        r'st\.button\(\s*"([^"]+)",\s*key="admin_clear_alert_cache"',
        source,
    )
    assert match, "زر مسح الذاكرة المؤقتة مش موجود"
    label = match.group(1)
    assert "مؤقتة" in label, label


def test_panel_buttons_wrap_instead_of_cutting_the_label():
    """أزرار اللوحة لازم تلتف على سطرين بدل ما النص يتقطع بنقط."""
    css = _read("css/polish.css")
    rule = re.search(
        r"\.st-key-admin_panel \.stButton > button p \{([^}]*)\}",
        css,
        re.S,
    )
    assert rule, "قاعدة التفاف نصوص أزرار اللوحة مش موجودة"
    body = rule.group(1)
    assert "white-space: normal" in body
    assert "text-overflow: clip" in body


def test_the_telegram_tab_shows_no_stored_alert_counter():
    """مفيش عدّاد على الشاشة، ومفيش رسالة بتقول «مفيش حاجة تمسحها»."""
    source = _read("secret_admin_panel.py")
    assert "التنبيهات المخزنة" not in source
    assert "لا توجد ذاكرة مؤقتة لمسحها" not in source
    # والعدد مابيتعرضش من stats جوه التبويب
    tab = source.split("def _render_telegram_tab")[1].split("def ")[0]
    assert "total_alerts" not in tab
    assert "admin-headcount" not in tab


def test_cache_alerts_counts_only_the_local_file(tmp_path, monkeypatch):
    engine = _FakeEngine(rows=42)
    empty = _manager(tmp_path, monkeypatch, engine=engine)
    assert empty.get_stats()["cache_alerts"] == 0
    assert empty.get_stats()["total_alerts"] == 42

    filled = _manager(tmp_path, monkeypatch, engine=engine, alerts={"a": {}, "b": {}})
    assert filled.get_stats()["cache_alerts"] == 2


def test_the_clear_button_condition_is_the_local_cache_not_the_database():
    """الشرط في الكود هو cache_alerts، مش total_alerts ولا وجود الملف."""
    source = _read("secret_admin_panel.py")
    tab = source.split("def _render_telegram_tab")[1].split("def ")[0]
    assert 'if stats["cache_alerts"]:' in tab
    assert "cache_file_exists" not in tab


def test_forced_send_note_says_it_ignores_the_send_record():
    source = _read("secret_admin_panel.py")
    assert "سيتجاهل سجل الإرسال" in source
    assert "سيتجاهل ذاكرة التخزين المؤقت" not in source
