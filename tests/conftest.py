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

import db_access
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
    uri = db_access.psycopg2_url(uri)
    try:
        from sqlalchemy.engine import make_url

        parsed = make_url(uri)
        # A socket-path URI carries the directory in the query, not in host.
        host = parsed.host or (parsed.query or {}).get("host", "") or ""
    except Exception:  # noqa: BLE001 - رابط مش مفهوم: الاختبار نفسه هو اللي يقول
        return None
    # A unix-socket path (pgserver, a local cluster started with -k) is local by
    # definition, and the CI/dummy databases run that way.
    if host.startswith("/"):
        return uri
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


# أخطاء "الشيء موجود بالفعل": الترحيل اتنفّذ قبل كده على قاعدة قديمة من غير سجل.
# "Already exists": the file ran before, on a database that never had a ledger. That
# is the one state this tolerates, and it records the file as applied.
#
# Nothing about a *failed* migration is tolerated. 42P13 ("cannot change name of
# input parameter") is deliberately NOT here: the double replay that produced it is
# gone - there is one path now, and a database built by scripts/migrate.mjs has every
# file recorded, so nothing replays. If a real SQL error appears, this must stop and
# name the file, which is what it does.
_ALREADY_THERE = {
    "42710",
    "42P07",
    "42701",
    "42723",
    "42P16",
    "42P06",
    "42P05",
}


def _ledger(uri):
    """نسخة بايثون من قواعد api/src/migrations.ts: لا إعادة تنفيذ، ورفض ملف اتغيّر."""
    import hashlib

    engine = create_engine(uri)
    try:
        raw = engine.raw_connection()
        try:
            dbapi = raw.driver_connection
            dbapi.autocommit = True
            cur = dbapi.cursor()
            try:
                cur.execute("set client_encoding to 'UTF8'")
                cur.execute(
                    "create table if not exists schema_migrations ("
                    " version text primary key,"
                    " checksum text not null,"
                    " applied_at timestamptz not null default now())"
                )
                cur.execute("select version, checksum from schema_migrations")
                recorded = dict(cur.fetchall())
                applied = []
                for path in API_MIGRATIONS:
                    digest = hashlib.sha256(path.read_bytes()).hexdigest()
                    seen = recorded.get(path.name)
                    if seen == digest:
                        continue
                    if seen is not None:
                        raise AssertionError(
                            f"{path.name} changed after it was applied to this test database "
                            f"({seen[:12]} -> {digest[:12]}). The runner refuses that too: add a new "
                            "migration, or drop and recreate the local database."
                        )
                    try:
                        cur.execute("begin")
                        cur.execute(path.read_text(encoding="utf-8"))
                        cur.execute(
                            "insert into schema_migrations (version, checksum) values (%s, %s)",
                            (path.name, digest),
                        )
                        cur.execute("commit")
                        applied.append(path.name)
                    except Exception as e:  # noqa: BLE001
                        cur.execute("rollback")
                        code = getattr(e, "pgcode", None) or getattr(
                            e, "sqlstate", None
                        )
                        if code in _ALREADY_THERE:
                            # قاعدة قديمة عمرها ما شافت السجل: الشيء موجود بالفعل، فنسجّل
                            # إن الملف اتنفّذ بدل ما نفشل على قاعدة سليمة.
                            cur.execute(
                                "insert into schema_migrations (version, checksum) values (%s, %s)"
                                " on conflict (version) do nothing",
                                (path.name, digest),
                            )
                            continue
                        raise AssertionError(
                            f"upgrade stopped at {path.name}: {e}"
                        ) from e
                return applied
            finally:
                cur.close()
        finally:
            raw.close()
    finally:
        engine.dispose()


def _ensure_schema(uri):
    """المخطط كامل: الترحيلات الناقصة بالسجل، وبعدها جداول بايثون.

    مسار واحد للقاعدة الفاضية وللقاعدة القديمة. قبل كده كان فيه مساران: تركيب
    بارد بينفّذ كل ملف، وبعده السجل بيعيد تنفيذها كلها لأنه لاقى نفسه فاضي - و017
    بتفشل في الإعادة لأن 025 غيّرت اسم باراميتر الدالة. مسار واحد بيحل الحالتين:
    السجل بينفّذ اللي مش مسجّل بس.
    """
    applied = _ledger(uri)
    _run_sql_file(uri, PYTHON_SIDE_SCHEMA)
    # حساب أدمن حقيقي: الدفتر بيقرا حساب صاحبه من جدول accounts، والتركيب البارد
    # بيسيب الجدول فاضي. من غير الصف ده الدفتر بيقف برسالة RLS بدل ما يقرا صفر صف.
    # (السطر ده كان بعد return فماكانش بيتنفّذ - والسبب ده هو اللي خلّى اختبار
    # VACUUM على Postgres الحقيقي يفشل في CI.)
    _run_sql_file(uri, _ADMIN_ACCOUNT_SQL)
    return applied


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
        # The check that used to be here (does tbill_purchases exist?) is gone with
        # the two-path install: _ensure_schema asks the ledger, not the table.
    # Row 50: قاعدة محلية قديمة كانت بتتساب زي ما هي، فأي ترحيل جديد ماكانش
    # بيتنفّذ عليها والاختبارات تشتغل على مخطط أقدم من المستودع - وده أسوأ من
    # الفشل، لأنه بيعدّي. دلوقتي الترحيلات الناقصة بتتنفّذ، والملف اللي اتغيّر بعد
    # ما اتنفّذ بيفشل بصوت عالي زي ما المشغّل بيعمل في الإنتاج. والقاعدة الفاضية
    # بتمشي من نفس المسار.
    _ensure_schema(uri)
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
