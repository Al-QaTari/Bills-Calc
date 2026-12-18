"""إعداد مشترك للاختبارات.

مخزن مصادقة الموقع وحدة واحدة لكل بروسيس (زي Streamlit)، فمن غير تصفيره بين
الاختبارات قفل من اختبار بيسرّب لاختبار تاني، والاختبارات تبقى معتمدة على الترتيب.

والمخطط: التطبيق مابينشئش جداول وقت التشغيل من 2026-12-17، فقاعدة فاضية معناها
كل اختبار بيلمس قاعدة حقيقية بيفشل برسالة "مخطط ناقص". الاختبارات هنا بتجهّز
مخططها بنفسها من نفس الملف اللي المشغّل بينفذه في التركيب البارد
(`scripts/sql/python_side_tables.sql`)، بدل ما تتوقع قاعدة جاهزة.
"""

import os
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text

import site_auth

ROOT = Path(__file__).resolve().parent.parent
PYTHON_SIDE_SCHEMA = ROOT / "scripts" / "sql" / "python_side_tables.sql"
# ترحيلات الـAPI بترتيبها: هي اللي بتملك جدول الدفتر (tbill_purchases من 000،
# وأعمدته من 002 و014). بننفّذها هي نفسها بدل ما نكتب نسخة تانية من الـDDL هنا
# وتفرق عن الأصل بصمت.
API_MIGRATIONS = sorted((ROOT / "api" / "sql").glob("*.sql"))
# نفس الحساب اللي tests/support.py بيزرعه في قواعد الاختبار التانية.
ADMIN_ACCOUNT_ID = "99999999-9999-9999-9999-999999999999"
_ADMIN_ACCOUNT_SQL = ROOT / "tests" / "sql" / "admin_account.sql"
_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
# الجداول اللي scripts/sql/python_side_tables.sql بيملكها.
PYTHON_SIDE_TABLES = (
    "cbe_t_bills",
    "sent_alerts",
    "update_state",
    "pipeline_heartbeat",
    "site_sessions",
    "site_login_attempts",
)

_schema_engine = None


def _local_postgres_uri():
    """POSTGRES_URI لو كان محلي، وإلا None (مش بنلمس قاعدة مش محلية)."""
    uri = os.environ.get("POSTGRES_URI")
    if not uri:
        return None
    uri = uri.replace("postgres://", "postgresql://", 1)
    try:
        from sqlalchemy.engine import make_url

        host = make_url(uri).host or ""
    except Exception:  # noqa: BLE001 - رابط مش مفهوم: الاختبار نفسه هو اللي يقول
        return None
    return uri if host in _LOCAL_HOSTS else None


def _run_sql_file(uri, path):
    """ينفّذ ملف SQL زي psql: ملف كامل على اتصال AUTOCOMMIT، ملف ورا ملف."""
    engine = create_engine(uri)
    try:
        raw = engine.raw_connection()
        try:
            # السواقة نفسها، مش الغلاف: الملف فيه '%' (010 و030) فمينفعش يعدي على
            # SQLAlchemy، وautocommit لازم يتظبط على الاتصال الحقيقي عشان الـDDL يثبت.
            dbapi = raw.driver_connection
            dbapi.autocommit = True
            cur = dbapi.cursor()
            try:
                cur.execute("set client_encoding to 'UTF8'")
                cur.execute(path.read_text(encoding="utf-8"))
            finally:
                cur.close()
        finally:
            raw.close()
    finally:
        engine.dispose()


def _cold_install(uri):
    """التركيب البارد الحقيقي: ترحيلات api/sql بالترتيب، وبعدها جداول بايثون."""
    for path in API_MIGRATIONS:
        try:
            _run_sql_file(uri, path)
        except Exception as e:  # noqa: BLE001
            raise AssertionError(f"cold install stopped at {path.name}: {e}") from e
    _run_sql_file(uri, PYTHON_SIDE_SCHEMA)
    # حساب أدمن حقيقي: الدفتر بيقرا حساب صاحبه من جدول accounts، والتركيب البارد
    # بيسيب الجدول فاضي. من غير الصف ده الدفتر بيقف برسالة RLS بدل ما يقرا صفر صف.
    _run_sql_file(uri, _ADMIN_ACCOUNT_SQL)


@pytest.fixture(autouse=True)
def _python_side_schema_on_postgres():
    """ينشئ جداول بايثون على قاعدة الاختبار لو ناقصة (مكرر التنفيذ آمن).

    بيتشيّك كل اختبار بدل مرة واحدة في الجلسة، لأن اختبار واحد (اللي بيتأكد إن
    التطبيق بيرفض ينشئ الجدول) بيسقط cbe_t_bills عن قصد، واللي بعده محتاجه.
    """
    global _schema_engine
    uri = _local_postgres_uri()
    if uri is None or not PYTHON_SIDE_SCHEMA.exists():
        yield
        return
    if _schema_engine is None:
        _schema_engine = create_engine(uri)
    with _schema_engine.begin() as conn:
        # الملف مكتوب بالعربي، وقاعدة بـSQL_ASCII بترفضه. الإنتاج وCI بـUTF8،
        # والسطر ده بيخلي الاختبار يشتغل على أي قاعدة محلية من غير مفاجآت.
        conn.execute(text("set client_encoding to 'UTF8'"))
        ledger_table = conn.execute(text("select to_regclass('tbill_purchases')"))
    if ledger_table.scalar() is None:
        # قاعدة عمرها ما شافت مخطط: تركيب بارد بالملفات الحقيقية، مش نسخة هنا.
        _cold_install(uri)
    with _schema_engine.begin() as conn:
        conn.execute(text("set client_encoding to 'UTF8'"))
        # كل جدول في الملف، مش جدولين: اختبارات الحجم بتسقط sent_alerts عن قصد
        # عشان تمثّل قاعدة فاضية، واللي بعدها محتاجها موجودة.
        present = conn.execute(
            text(
                "select " + ", ".join(f"to_regclass('{t}')" for t in PYTHON_SIDE_TABLES)
            )
        ).first()
        if not all(present):
            conn.execute(text(PYTHON_SIDE_SCHEMA.read_text(encoding="utf-8")))
        # تصفير حالة الدخول: المخزن بقى في القاعدة، فمحاولة فاشلة في اختبار
        # بتقفل الموقع على اللي بعده. الاختبار اللي عايز قفل بيعمله بنفسه.
        for table in ("site_login_attempts", "site_sessions", "site_auth_state"):
            if conn.execute(text(f"select to_regclass('{table}')")).scalar():
                conn.execute(text(f"delete from {table}"))
    yield


@pytest.fixture(autouse=True)
def _fresh_site_auth_store():
    site_auth.reset_store()
    yield
    site_auth.reset_store()
