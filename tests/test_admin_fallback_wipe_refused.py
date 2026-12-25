"""المسح من لوحة الإدارة على النسخة المحلية: يترفض ويقول السبب.

لما PostgreSQL يقع، التطبيق بيقرأ من نسخة SQLite محلية. لو زرار المسح
شغال ساعتها، المسح بيتم على الملف المحلي بس وقاعدة البيانات الحقيقية
تفضل زي ما هي، والرسالة بتقول "تم المسح بنجاح!". الاختبارات دي بتتأكد
إن المسح مرفوض على النسخة المحلية وبيرجع سبب واضح، وإنه لسه شغال على
PostgreSQL.
"""

import db_manager
import postgres_manager
import secret_admin_panel
from db_manager import SQLiteDBManager


class _FakeManager:
    """مدير وهمي بيسجّل كل نداء مسح."""

    def __init__(self):
        self.cleared = 0

    def clear_all_data(self):
        self.cleared += 1


def _panel(data_store, manager):
    panel = secret_admin_panel.SecretAdminPanel.__new__(
        secret_admin_panel.SecretAdminPanel
    )
    panel.data_store = data_store
    panel.db_manager = manager
    return panel


def test_sqlite_manager_is_marked_as_the_fallback():
    assert SQLiteDBManager.is_fallback is True
    assert postgres_manager.PostgresDBManager.is_fallback is False


def test_wipe_is_refused_on_the_local_fallback_and_nothing_is_deleted():
    store = SQLiteDBManager(":memory:")
    manager = _FakeManager()
    panel = _panel(store, manager)

    done, message = panel.clear_all_data_guarded()

    assert done is False
    assert manager.cleared == 0, "مافيش أي مسح يتنفّذ على النسخة المحلية"
    assert "SQLite" in message
    assert "PostgreSQL" in message


def test_wipe_still_runs_on_postgresql():
    store = object.__new__(postgres_manager.PostgresDBManager)
    manager = _FakeManager()
    panel = _panel(store, manager)

    done, message = panel.clear_all_data_guarded()

    assert done is True
    assert manager.cleared == 1
    assert "تم المسح" in message


def test_panel_names_the_database_it_acts_on():
    sqlite_store = SQLiteDBManager(":memory:")
    pg_store = object.__new__(postgres_manager.PostgresDBManager)

    assert "SQLite" in secret_admin_panel.database_label(sqlite_store)
    assert secret_admin_panel.database_label(pg_store) == "PostgreSQL"
    # السطر ظاهر في اللوحة نفسها، مش في تبويب واحد بس
    source = open("secret_admin_panel.py", encoding="utf-8").read()
    assert 'st.caption(f"قاعدة البيانات: {database_label(self.data_store)}")' in source
    # والتبويب المدمّر بيوقف قبل ما يعرض الزرار
    assert "if not allowed:" in source and "st.error(refusal)" in source
