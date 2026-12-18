"""أدوات إعداد قاعدة الاختبارات: الجداول بتتنشأ هنا، مش في التطبيق.

من 2026-12-17 التطبيق مابينشئش جداول وقت التشغيل (دور قاعدة بايثون الجديد ماعندوش
CREATE، والمخطط ملك الترحيلات)، فبقى بيفحص المخطط وبيقف برسالة واضحة. أي اختبار
محتاج جدول بيعمله بنفسه من هنا قبل ما يبني الـ store، والاختبار اللي بيتأكد من رسالة
"المخطط ناقص" بيسيب الجدول غايب عن قصد.
"""

from __future__ import annotations

from sqlalchemy import create_engine, text

import db_access
import ledger


def ensure_ledger_schema(engine):
    """ينشئ جدول الدفتر بأعمدته الحالية على المحرك ده (مرة واحدة، ومكرر التنفيذ آمن)."""
    ledger.metadata.create_all(engine, tables=[ledger.purchases])
    return engine


# حساب الأدمن في قاعدة الاختبار. المخطط الحالي (بعد 002) كل إذن فيه account_id
# إجباري، فأي اختبار بيضيف إذن محتاج حساب زي الإنتاج بالظبط.
ADMIN_ACCOUNT = "99999999-9999-9999-9999-999999999999"


def ensure_accounts(engine, admin_id: str = ADMIN_ACCOUNT):
    """جدول accounts بحساب أدمن واحد، لو الجدول مش موجود أو فاضي."""
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE IF NOT EXISTS accounts ("
                "id varchar(36) primary key, is_admin boolean,"
                " created_at timestamp default current_timestamp)"
            )
        )
        if not conn.execute(text("select count(*) from accounts")).scalar():
            conn.execute(
                text("insert into accounts (id, is_admin) values (:id, true)"),
                {"id": admin_id},
            )
    return engine


def ledger_engine(url: str = "sqlite://", *, accounts: bool = True):
    """محرك sqlite فيه جدول الدفتر وحساب الأدمن (المخطط الحالي)."""
    engine = ensure_ledger_schema(create_engine(url))
    return ensure_accounts(engine) if accounts else engine


def ensure_sent_alerts(target):
    """جدول سجل التنبيهات (نفس تعريف scripts/sql/python_side_tables.sql)."""
    engine = (
        create_engine(db_access.psycopg2_url(target))
        if isinstance(target, str)
        else target
    )
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE IF NOT EXISTS sent_alerts "
                "(alert_hash VARCHAR(64) PRIMARY KEY, sent_at VARCHAR(40))"
            )
        )
    return engine


def ensure_update_state(engine):
    """جدول حالة التحديث (عداد الفشل المتتالي)."""
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE IF NOT EXISTS update_state "
                "(state_key VARCHAR(64) PRIMARY KEY, "
                "state_value VARCHAR(255), updated_at VARCHAR(40))"
            )
        )
    return engine


def ensure_cbe_table(target):
    """جدول العوائد (نفس تعريف scripts/sql/python_side_tables.sql).

    postgres_manager مابينشئش الجدول من 2026-12-17، فاختبار على قاعدة فاضية بيعمله
    بنفسه هنا، وده بالظبط اللي الترحيل بيعمله في الإنتاج.
    """
    import constants as C

    engine = (
        create_engine(db_access.psycopg2_url(target))
        if isinstance(target, str)
        else target
    )
    with engine.begin() as conn:
        conn.execute(
            text(
                'CREATE TABLE IF NOT EXISTS "' + C.TABLE_NAME + '" ('
                '"tenor" INTEGER NOT NULL, "yield" REAL NOT NULL, '
                '"session_date" TEXT NOT NULL, "scrape_date" TIMESTAMPTZ NOT NULL, '
                'PRIMARY KEY ("tenor", "session_date"))'
            )
        )
    return engine


def ensure_deleted_exports(engine):
    """جدول نسخ الاسترداد (011). العمود row_data نص في sqlite، jsonb في بوستجريس."""
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE IF NOT EXISTS deleted_bill_exports ("
                "account_id varchar(36) not null, bill_id integer not null, "
                "deleted_at timestamp default current_timestamp, row_data text not null)"
            )
        )
    return engine
