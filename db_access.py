"""
الوصول لقاعدة البيانات: هوية الحساب على كل اتصال، وفحص المخطط بدل إنشائه.

قاعدتان، بعد فصل دور قاعدة البيانات لبايثون (`bills_py`):

1. التطبيق ما بينشئش جداول وقت التشغيل. الدور الجديد ماعندوش CREATE، والمخطط ملك
   الترحيلات. التطبيق بيفحص إن الجدول والأعمدة موجودة، ولو ناقصة بيقف برسالة
   واضحة بتقول ينفّذ أنهي ملف، بدل ما يطلع Permission denied أو يشتغل ناقص.
2. هوية الحساب بتتحط على كل اتصال (`app.account_id`) من إعداد صريح، لأن الدور
   الجديد خاضع لـ RLS. من غيرها كل استعلام بيرجع صفر صف، وده بيبان بالظبط زي دفتر
   فاضي، وده أسوأ نتيجة ممكنة. الحساب الناقص خطأ ظاهر وقت الإقلاع، مش نتيجة فاضية.

الملف ده بيتستورد من ledger.py اللي بيشتغل كمان في workflow خفيف من غير streamlit
ومن غير pandas، فمفيش أي استيراد تقيل على مستوى الملف: streamlit بيتستورد جوه
الدالة اللي بتقرا الإعداد.
"""

from __future__ import annotations

import logging
import os
import weakref
from typing import Iterable, List, Optional

logger = logging.getLogger(__name__)

# الحساب اللي الموقع بيخدمه. مصدره متغير بيئة أو أسرار Streamlit.
ACCOUNT_ENV = "BILLS_ACCOUNT_ID"
# وضع الطوارئ: الموقع يقرا ومابيكتبش. أي قيمة غير فاضية غير (0/false/no/off) تفعّله.
READ_ONLY_ENV = "BILLS_READ_ONLY"
# بعد التحويل لدور bills_py: خلّي الاتصال يرفض الإقلاع لو RLS مش شغالة فعلًا.
REQUIRE_RLS_ENV = "BILLS_REQUIRE_RLS"
# الاسم اللي السياسات في api/sql بتقراه.
ACCOUNT_SETTING = "app.account_id"

_TRUE = ("1", "true", "yes", "on")


class SchemaMissing(RuntimeError):
    """المخطط ناقص: التطبيق بيفحص وبيقف، مابينشئش."""


READ_ONLY_MESSAGE = (
    "الموقع في وضع القراءة فقط: كل الأرقام بتتعرض زي ما هي، وأي حفظ أو تعديل "
    "أو حذف متوقف لحد ما الوضع يتقفل (BILLS_READ_ONLY)."
)


# السائق صريح في الرابط قبل create_engine: من SQLAlchemy 2.1 بقى postgresql://
# معناه سائق psycopg (v3)، والتطبيق بيشحن psycopg2 بس. أي محرك من رابط من غير
# سائق بيفشل بـ ModuleNotFoundError. الرابط اللي فيه سائق أصلًا بيتساب زي ما هو.
_PSYCOPG2_PREFIXES = ("postgres://", "postgresql://")
_PSYCOPG2_URL = "postgresql+psycopg2://"


def psycopg2_url(uri: str) -> str:
    """الرابط بسائق psycopg2 صريح، سواء جه postgres:// أو postgresql://."""
    for prefix in _PSYCOPG2_PREFIXES:
        if uri.startswith(prefix):
            return _PSYCOPG2_URL + uri[len(prefix) :]
    return uri


def _setting(name: str) -> str:
    """قيمة إعداد من متغير بيئة، وبعده من أسرار Streamlit (لو احنا جوه Streamlit)."""
    value = os.environ.get(name)
    if value is not None and str(value).strip():
        return str(value).strip()
    try:
        import streamlit as st  # جوه الدالة: الملف بيتشغّل في workflows من غير streamlit
    except Exception:  # noqa: BLE001
        return ""
    try:
        secret = st.secrets.get(name, "")
    except Exception:  # noqa: BLE001
        return ""
    return str(secret or "").strip()


def configured_account_id() -> Optional[str]:
    """الحساب المضبوط صراحةً، أو None لو مش مضبوط."""
    return _setting(ACCOUNT_ENV) or None


def read_only_mode() -> bool:
    """هل وضع القراءة فقط مفتوح؟ (BILLS_READ_ONLY=1)"""
    raw = _setting(READ_ONLY_ENV).lower()
    return raw in _TRUE


def write_blocked() -> str:
    """رسالة منع الكتابة لو وضع القراءة فقط مفتوح، أو نص فاضي لو الكتابة مسموحة."""
    return READ_ONLY_MESSAGE if read_only_mode() else ""


def looks_read_only(error: BaseException) -> bool:
    """هل الخطأ ده معناه إن القاعدة بترفض الكتابة (دور قراءة فقط أو ترانزاكشن)؟"""
    text = f"{type(error).__name__} {error}".lower()
    return (
        "readonlysqltra" in text
        or "read-only transaction" in text
        or ("cannot execute" in text and "read-only" in text)
    )


def is_postgres(engine) -> bool:
    """هل المحرك ده بوستجريس؟ (sqlite في الاختبارات مش محتاج أي حاجة من هنا)"""
    return getattr(getattr(engine, "dialect", None), "name", "") == "postgresql"


_CONTEXTS: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()
_LISTENERS: "weakref.WeakSet" = weakref.WeakSet()


def apply_account_context(engine, account_id: Optional[str]) -> bool:
    """
    يحط `app.account_id` على كل اتصال جديد من المحرك ده.

    مرة واحدة لكل محرك (مش مع كل rerun)، والقيمة بتتقرا وقت فتح الاتصال من
    `_CONTEXTS` فلو اتغيرت الحساب اللي الموقع بيخدمه، الاتصالات الجديدة بس هي اللي
    بتاخد القيمة الجديدة. بيرجع True لو اتركب فعلًا.
    """
    if not account_id or not is_postgres(engine):
        return False
    _CONTEXTS[engine] = str(account_id)
    if engine in _LISTENERS:
        return True

    from sqlalchemy import event

    @event.listens_for(engine, "connect")
    def _set_account_on_connect(dbapi_connection, _record, _engine=engine):
        value = _CONTEXTS.get(_engine, "")
        cursor = dbapi_connection.cursor()
        try:
            # set_config مش SET: بيقبل باراميتر، ومفيش أي نص من بره بيتحط في الاستعلام.
            cursor.execute(
                f"select set_config('{ACCOUNT_SETTING}', %s, false)", (value,)
            )
            # من غير commit الإعداد بيروح مع أول rollback لما الاتصال يرجع للـ pool،
            # فالاستعلام اللي بعده على نفس الاتصال بيشوف سلسلة فاضية.
            dbapi_connection.commit()
        finally:
            cursor.close()

    _LISTENERS.add(engine)
    return True


def rls_status(engine, table: str = "tbill_purchases") -> dict:
    """هل RLS بتحمي الاتصال ده فعلًا؟ (row 41)

    ثلاثة أشياء بتخلي السياسات بلا معنى، وكلها بتترصد هنا من الكتالوج:

    1. الدور superuser أو عنده BYPASSRLS.
    2. الدور مالك الجدول - والمالك مستثنى من RLS إلا لو الجدول FORCE.
    3. RLS نفسها مقفولة على الجدول.

    بيرجع قاموس فيه كل حقيقة و`protected`: True لو مفيش حاجة من التلاتة.
    """
    from sqlalchemy import text

    facts = {
        "role": "",
        "superuser": False,
        "bypassrls": False,
        "table_owner": False,
        "rls_enabled": False,
        "rls_forced": False,
        "protected": False,
    }
    if not is_postgres(engine):
        return facts
    with engine.connect() as conn:
        row = (
            conn.execute(
                text(
                    "select current_user as role,"
                    " coalesce((select rolsuper from pg_roles where rolname = current_user), false) as superuser,"
                    " coalesce((select rolbypassrls from pg_roles where rolname = current_user), false) as bypassrls,"
                    " coalesce((select pg_get_userbyid(relowner) = current_user from pg_class"
                    "           where oid = to_regclass(:table)), false) as table_owner,"
                    " coalesce((select relrowsecurity from pg_class where oid = to_regclass(:table)), false) as rls_enabled,"
                    " coalesce((select relforcerowsecurity from pg_class where oid = to_regclass(:table)), false) as rls_forced"
                ),
                {"table": table},
            )
            .mappings()
            .first()
        )
    if row:
        facts.update({key: row[key] for key in facts if key in row})
    facts["protected"] = not (
        facts["superuser"]
        or facts["bypassrls"]
        or (facts["table_owner"] and not facts["rls_forced"])
        or not facts["rls_enabled"]
    )
    return facts


def require_rls(engine, table: str = "tbill_purchases") -> dict:
    """بيسجّل الحقيقة، وبيقف بس لما BILLS_REQUIRE_RLS=1.

    القاعدة مقصودة إنها مش قاتلة افتراضيًا: الموقع دلوقتي متصل بالمالك، ولو
    خلّيناها ترفض الإقلاع كان النشر ده هيوقّع الموقع قبل ما حد يحوّل الرابط.
    اللي بيحصل: سطر خطأ واضح في اللوج، والفحص بيقف لما هو يطلب.
    """
    facts = rls_status(engine, table)
    if facts["protected"]:
        return facts
    reason = (
        "superuser"
        if facts["superuser"]
        else (
            "bypassrls"
            if facts["bypassrls"]
            else (
                "table owner without FORCE"
                if facts["table_owner"]
                else "row-level security is not enabled"
            )
        )
    )
    message = (
        f"RLS لا تحمي اتصال الموقع: الدور {facts['role'] or '?'} ({reason}). "
        "سياسات api/sql لا تُطبَّق على هذا الاتصال، فأي استعلام ناقص الفلترة يرى بيانات حساب آخر. "
        "حوّل POSTGRES_URI إلى دور bills_py ثم نفّذ scripts/verify_python_role.py."
    )
    if _setting(REQUIRE_RLS_ENV).lower() in _TRUE:
        raise SchemaMissing(message)
    logger.error("❌ " + message)
    return facts


def schema_gaps(engine, table: str, columns: Iterable[str] = ()) -> List[str]:
    """الأجزاء الناقصة من المخطط: اسم الجدول لو مش موجود، أو أسماء الأعمدة الناقصة."""
    from sqlalchemy import inspect
    from sqlalchemy.exc import NoInspectionAvailable

    try:
        inspector = inspect(engine)
    except NoInspectionAvailable:
        # محرك وهمي في الاختبارات (مش SQLAlchemy Engine حقيقي): مفيش مخطط يتفحص.
        return []
    if table not in inspector.get_table_names():
        return [table]
    have = {column["name"] for column in inspector.get_columns(table)}
    return [name for name in columns if name not in have]


def require_schema(
    engine,
    table: str,
    columns: Iterable[str] = (),
    migration: str = "",
) -> None:
    """بيقف برسالة واضحة لو المخطط ناقص. الرسالة بتقول ينفّذ أنهي ملف."""
    gaps = schema_gaps(engine, table, columns)
    if not gaps:
        return
    missing = "، ".join(gaps)
    where = f" نفّذ {migration} الأول." if migration else ""
    raise SchemaMissing(f"مخطط القاعدة ناقص: {missing}.{where}")
