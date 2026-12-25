import logging
import os
import threading
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd
import pytz
import streamlit as st
from dotenv import load_dotenv
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

import constants as C
import db_access
from gaps import ISSUE_DATE_COLUMN, find_session_gaps
from scrape_guards import (
    PartialScrapeError,
    alarm_partial_scrape,
    guard_partial_write,
    kept_issue_dates,
    restore_issue_dates,
)
from tenors import (
    latest_active_rows,
    normalize_tenor_column,
    yield_change_alerts,
)
from timeutil import cairo_now
from treasury_core.ports import HistoricalDataStore

load_dotenv()

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# محرك اتصال مشترك: كل العمليات في نفس البروسيس تستخدم نفس الـ pool
# Shared engine: every manager in a process reuses one small pool.
# ---------------------------------------------------------------------------
_ENGINES: Dict[str, Any] = {}
_ENGINES_LOCK = threading.Lock()


def _env_int(name: str, default: int, minimum: int) -> int:
    """Read an int env var; invalid or too-small values fall back safely."""
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        value = int(str(raw).strip())
    except ValueError:
        logger.warning(f"قيمة غير صالحة للمتغير {name}، سيتم استخدام {default}")
        return default
    return value if value >= minimum else default


def _get_shared_engine(sqlalchemy_uri: str):
    """Return one engine per URI with a small, self-healing pool."""
    with _ENGINES_LOCK:
        engine = _ENGINES.get(sqlalchemy_uri)
        if engine is None:
            # One factory for every engine (db_access.connect_engine), so the RLS
            # check is not something a new path can forget.
            engine = db_access.connect_engine(
                sqlalchemy_uri,
                purpose="postgres_manager",
                pool_size=_env_int("PG_POOL_SIZE", 3, 1),
                max_overflow=_env_int("PG_MAX_OVERFLOW", 3, 0),
                pool_timeout=_env_int("PG_POOL_TIMEOUT", 30, 1),
                pool_pre_ping=True,
                pool_recycle=1800,
                connect_args={"connect_timeout": 10},
            )
            _ENGINES[sqlalchemy_uri] = engine
        return engine


def dispose_shared_engines() -> None:
    """Close every pooled connection (call at the end of short scripts)."""
    with _ENGINES_LOCK:
        engines = list(_ENGINES.values())
        _ENGINES.clear()
    for engine in engines:
        try:
            engine.dispose()
        except Exception as e:  # pragma: no cover
            logger.warning(f"تعذر إغلاق اتصالات القاعدة: {e}")


class PostgresDBManager(HistoricalDataStore):
    #: The real database. Destructive admin actions are allowed here and only
    #: here (see secret_admin_panel.destructive_allowed).
    is_fallback = False

    def __init__(self):
        self.conn_uri = os.environ.get("POSTGRES_URI")
        if not self.conn_uri:
            raise ValueError("متغير البيئة POSTGRES_URI غير موجود.")

        sqlalchemy_uri = db_access.psycopg2_url(self.conn_uri)
        self.engine = _get_shared_engine(sqlalchemy_uri)
        self._init_db()

    def _get_connection(self):
        return self.engine.connect()

    def _init_db(self) -> None:
        """فحص إن جدول العوائد موجود. الإنشاء ملك الترحيلات، مش وقت التشغيل.

        الدور الجديد لبايثون ماعندوش CREATE، فالإنشاء هنا كان بيوقع الموقع كله
        بـ permission denied عند الإقلاع. الفحص بيرجّع رسالة بتقول ينفّذ أنهي ملف.
        """
        try:
            db_access.require_schema(
                self.engine,
                C.TABLE_NAME,
                (
                    C.TENOR_COLUMN_NAME,
                    C.YIELD_COLUMN_NAME,
                    C.SESSION_DATE_COLUMN_NAME,
                    C.DATE_COLUMN_NAME,
                ),
                migration="ترحيلات api/sql (أو scripts/sql/python_side_tables.sql)",
            )
        except db_access.SchemaMissing as e:
            logger.error(f"❌ {e}")
            raise

    def save_data(self, df: pd.DataFrame) -> None:
        if df.empty:
            logger.warning("⚠️ لا توجد بيانات للحفظ.")
            return

        df_to_save = df.copy()
        if "session_date_dt" in df_to_save.columns:
            df_to_save.drop(columns=["session_date_dt"], inplace=True)

        # التحقق من صحة التواريخ قبل الحفظ
        df_to_save[C.DATE_COLUMN_NAME] = pd.to_datetime(
            df_to_save[C.DATE_COLUMN_NAME], errors="coerce"
        )

        # التحقق من وجود تواريخ غير صالحة (1970-01-01)
        invalid_dates = df_to_save[C.DATE_COLUMN_NAME].dt.year == 1970
        if invalid_dates.any():
            logger.warning(
                f"⚠️ تم العثور على {invalid_dates.sum()} سجل بتاريخ غير صالح (1970)، سيتم إزالته"
            )
            df_to_save = df_to_save[~invalid_dates]

        df_to_save = df_to_save[df_to_save[C.DATE_COLUMN_NAME].notnull()]
        if df_to_save.empty:
            logger.warning("⚠️ لم يتم حفظ أي بيانات: جميع القيم الزمنية غير صالحة.")
            return

        if df_to_save[C.DATE_COLUMN_NAME].dt.tz is None:
            df_to_save[C.DATE_COLUMN_NAME] = df_to_save[
                C.DATE_COLUMN_NAME
            ].dt.tz_localize("UTC")
        else:
            df_to_save[C.DATE_COLUMN_NAME] = df_to_save[
                C.DATE_COLUMN_NAME
            ].dt.tz_convert("UTC")

        session_dates = df_to_save[C.SESSION_DATE_COLUMN_NAME].unique().tolist()
        records = df_to_save.to_dict("records")

        # سحب ناقص مش بيمسح المخزون: نقارن آجال كل جلسة باللي متخزن قبل أي حذف
        incoming = {
            str(sd): set(
                int(t)
                for t in df_to_save[df_to_save[C.SESSION_DATE_COLUMN_NAME] == sd][
                    C.TENOR_COLUMN_NAME
                ]
            )
            for sd in session_dates
        }
        # محاولتين: لو كاتبين اتنين لنفس الجلسة الجديدة في نفس اللحظة (مثلًا زر التحديث السريع في
        # التطبيق مع تشغيلة الـ workflow)، التاني بيخبط في المفتاح الأساسي. بنعيد مرة واحدة: المرة دي
        # الحذف بيشوف الصفوف اللي اتحفظت فعلًا وبيستبدلها. نفس معنى الاستبدال، بدون فشل.
        for attempt in (1, 2):
            try:
                with self._get_connection() as conn:
                    with conn.begin():
                        # سحب ناقص مش بيمسح المخزون: القراءة والحماية والحذف في نفس
                        # الـ transaction، فمفيش نافذة بين الفحص والمسح.
                        rows = conn.execute(
                            text(
                                f'SELECT "{C.SESSION_DATE_COLUMN_NAME}", "{C.TENOR_COLUMN_NAME}" '
                                f'FROM "{C.TABLE_NAME}"'
                            )
                        )
                        stored: dict = {}
                        for session_value, tenor_value in rows:
                            stored.setdefault(str(session_value), set()).add(
                                int(tenor_value)
                            )
                        guard_partial_write(stored, incoming)
                        # تاريخ الإصدار مش جاي من السحب (بيجي من الـ backfill)،
                        # فبنحفظه قبل الحذف ونرجّعه على الصفوف الجديدة في نفس
                        # المعاملة. من غيره أي جلسة اتحسبت مرتين تفقده.
                        kept_issues = kept_issue_dates(
                            conn,
                            C.TABLE_NAME,
                            C.SESSION_DATE_COLUMN_NAME,
                            C.TENOR_COLUMN_NAME,
                        )
                        conn.execute(
                            text(
                                f'DELETE FROM "{C.TABLE_NAME}" WHERE "{C.SESSION_DATE_COLUMN_NAME}" IN :session_dates'
                            ),
                            {"session_dates": tuple(session_dates)},
                        )
                        # حفظ الصفوف الجديدة
                        conn.execute(
                            text(f"""
                                INSERT INTO "{C.TABLE_NAME}"
                                ("{C.TENOR_COLUMN_NAME}", "{C.YIELD_COLUMN_NAME}",
                                 "{C.SESSION_DATE_COLUMN_NAME}", "{C.DATE_COLUMN_NAME}")
                                VALUES (:tenor, :yield, :session_date, :date)
                                """),
                            [
                                {
                                    "tenor": row[C.TENOR_COLUMN_NAME],
                                    "yield": row[C.YIELD_COLUMN_NAME],
                                    "session_date": row[C.SESSION_DATE_COLUMN_NAME],
                                    "date": row[C.DATE_COLUMN_NAME],
                                }
                                for row in records
                            ],
                        )
                        restore_issue_dates(
                            conn,
                            C.TABLE_NAME,
                            C.SESSION_DATE_COLUMN_NAME,
                            C.TENOR_COLUMN_NAME,
                            kept_issues,
                        )
                break
            except PartialScrapeError as e:
                alarm_partial_scrape(
                    e
                )  # تنبيه واحد في اليوم، والكتابة اتلغت (rollback)
                raise
            except IntegrityError:
                if attempt == 2:
                    logger.error(
                        "❌ فشل في حفظ البيانات إلى PostgreSQL: تعارض مفتاح بعد إعادة المحاولة",
                        exc_info=True,
                    )
                    raise
                logger.warning("⚠️ تعارض مع كاتب تاني لنفس الجلسة، إعادة المحاولة مرة.")
            except Exception as e:
                logger.error(
                    f"❌ فشل في حفظ البيانات إلى PostgreSQL: {str(e)}", exc_info=True
                )
                raise
        logger.info(f"💾 {len(df_to_save)} سجل تم حفظه في PostgreSQL.")

    def clear_all_data(self) -> None:
        try:
            with self._get_connection() as conn:
                with conn.begin():
                    conn.execute(
                        text(f'TRUNCATE TABLE "{C.TABLE_NAME}" RESTART IDENTITY;')
                    )
            logger.info(f"🗑️ تم مسح جميع البيانات من الجدول: {C.TABLE_NAME}")
        except Exception as e:
            logger.error(
                f"❌ فشل في مسح البيانات من PostgreSQL: {str(e)}", exc_info=True
            )
            raise

    def load_latest_data(
        self,
    ) -> Tuple[pd.DataFrame, Tuple[Optional[str], Optional[str]]]:
        try:
            with self._get_connection() as conn:
                query = text(f"""
                    SELECT
                        t."{C.TENOR_COLUMN_NAME}",
                        t."{C.YIELD_COLUMN_NAME}",
                        t."{C.SESSION_DATE_COLUMN_NAME}",
                        (SELECT MAX("{C.DATE_COLUMN_NAME}") FROM "{C.TABLE_NAME}") as max_scrape_date
                    FROM "{C.TABLE_NAME}" t
                """)
                df = pd.read_sql_query(query, conn)
                if not df.empty:
                    _max = df["max_scrape_date"].iloc[0]
                    df = latest_active_rows(
                        df, C.TENOR_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME
                    )
                    df["max_scrape_date"] = _max

                if df.empty or "max_scrape_date" not in df.columns:
                    return pd.DataFrame(), ("البيانات الأولية", None)

                max_scrape_date = df["max_scrape_date"].iloc[0]

                # التحقق من أن التاريخ ليس None أو NaT
                if pd.isnull(max_scrape_date):
                    logger.warning("⚠️ تاريخ الاستخراج غير صالح (None/NaT)")
                    return pd.DataFrame(), ("البيانات الأولية", None)

                last_update_dt_utc = pd.to_datetime(max_scrape_date, errors="coerce")
                if pd.isnull(last_update_dt_utc):
                    logger.warning("⚠️ فشل تحويل تاريخ الاستخراج")
                    return pd.DataFrame(), ("البيانات الأولية", None)

                # التحقق من أن التاريخ ليس 1970-01-01 (Unix epoch)
                if last_update_dt_utc.year == 1970:
                    logger.warning("⚠️ تاريخ الاستخراج غير صالح (1970-01-01)")
                    return pd.DataFrame(), ("البيانات الأولية", None)

                if last_update_dt_utc.tzinfo is None:
                    last_update_dt_utc = last_update_dt_utc.tz_localize("UTC")
                else:
                    last_update_dt_utc = last_update_dt_utc.tz_convert("UTC")

                cairo_tz = pytz.timezone(C.TIMEZONE)
                last_update_dt_cairo = last_update_dt_utc.astimezone(cairo_tz)

                last_update_date = last_update_dt_cairo.strftime("%Y-%m-%d")
                last_update_time = last_update_dt_cairo.strftime("%I:%M %p")

                df.drop(columns=["max_scrape_date"], inplace=True)
                return df, (last_update_date, last_update_time)

        except Exception as e:
            logger.warning(
                f"⚠️ لم يتم تحميل البيانات الأخيرة من PostgreSQL: {str(e)}",
                exc_info=True,
            )
            return pd.DataFrame(), ("البيانات الأولية", None)

    def load_all_historical_data(self) -> pd.DataFrame:
        try:
            df = self._load_all_historical_data_raw()
        except Exception:
            # الفشل بيتسجل جوه الدالة المخزّنة. هي بترمي الخطأ عشان st.cache_data
            # ما يخزّنش جدول فاضي لمدة 10 دقايق بعد عطل مؤقت في القاعدة.
            return pd.DataFrame()
        return normalize_tenor_column(
            df, C.TENOR_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME
        )

    @st.cache_data(ttl=600, max_entries=2, show_spinner=False)
    def _load_all_historical_data_raw(_self) -> pd.DataFrame:
        try:
            with _self.engine.connect() as conn:
                query = text(f'SELECT * FROM "{C.TABLE_NAME}"')
                df = pd.read_sql_query(query, conn)
                # عمود تاريخ الإصدار للمطابقة وكشف الفجوات بس، مش جزء من بيانات العرض
                df = df.drop(columns=[ISSUE_DATE_COLUMN], errors="ignore")

                if df.empty:
                    return pd.DataFrame()

                df[C.DATE_COLUMN_NAME] = pd.to_datetime(
                    df[C.DATE_COLUMN_NAME], utc=True
                )
                return df.sort_values(by=C.DATE_COLUMN_NAME, ascending=False)

        except Exception as e:
            logger.error(
                f"❌ فشل تحميل البيانات التاريخية من PostgreSQL: {str(e)}",
                exc_info=True,
            )
            raise

    def check_yield_changes(self, threshold_percent: float = 0.5) -> list:
        """تنبيهات تغيّر العائد لكل أجل مقابل جلسته السابقة (المنطق في tenors)."""
        try:
            return yield_change_alerts(
                self.load_all_historical_data(), threshold_percent
            )
        except Exception as e:
            logger.error(f"ERROR in check_yield_changes: {e}", exc_info=True)
            return []

    def get_latest_session_date(self) -> Optional[str]:
        try:
            with self._get_connection() as conn:
                with conn.begin():
                    query = text(f"""
                        SELECT "{C.SESSION_DATE_COLUMN_NAME}"
                        FROM "{C.TABLE_NAME}"
                        ORDER BY to_date("{C.SESSION_DATE_COLUMN_NAME}", 'DD/MM/YYYY') DESC
                        LIMIT 1;
                        """)
                    result = conn.execute(query).fetchone()
                    return result[0] if result else None
        except Exception as e:
            logger.error(
                f"❌ فشل في جلب آخر تاريخ جلسة من PostgreSQL: {str(e)}", exc_info=True
            )
            return None

    def detect_data_gaps(self) -> List[Dict[str, Any]]:
        try:
            with self._get_connection() as conn:
                from sqlalchemy import inspect as _sa_inspect

                has_issue = any(
                    col["name"] == ISSUE_DATE_COLUMN
                    for col in _sa_inspect(conn).get_columns(C.TABLE_NAME)
                )
                issue_select = f', "{ISSUE_DATE_COLUMN}"' if has_issue else ""
                query = text(f"""
                    SELECT DISTINCT "{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}"{issue_select}
                    FROM "{C.TABLE_NAME}"
                    """)
                rows = [tuple(row) for row in conn.execute(query).fetchall()]
            return find_session_gaps(rows)
        except Exception as e:
            logger.error(f"فشل في كشف الفجوات: {str(e)}", exc_info=True)
            return []

    def is_duplicate_data(self, new_data: pd.DataFrame) -> Tuple[bool, str]:
        if new_data.empty:
            return False, "البيانات فارغة"

        session_dates = new_data[C.SESSION_DATE_COLUMN_NAME].unique().tolist()

        try:
            with self._get_connection() as conn:
                # جلب كل الصفوف من قاعدة البيانات حيث session_date IN (...)
                placeholders = ",".join(
                    [f":session_date_{i}" for i in range(len(session_dates))]
                )
                select_sql = f'SELECT * FROM "{C.TABLE_NAME}" WHERE "{C.SESSION_DATE_COLUMN_NAME}" IN ({placeholders})'
                select_params = {
                    f"session_date_{i}": v for i, v in enumerate(session_dates)
                }
                current_data = pd.read_sql_query(
                    text(select_sql), conn, params=select_params
                )

                if current_data.empty:
                    return False, "لا توجد بيانات سابقة لهذه التواريخ"

                # قارن فقط الأعمدة الأساسية
                cols_to_compare = [
                    C.TENOR_COLUMN_NAME,
                    C.YIELD_COLUMN_NAME,
                    C.SESSION_DATE_COLUMN_NAME,
                ]
                current_data = current_data.sort_values(by=cols_to_compare).reset_index(
                    drop=True
                )
                new_data_sorted = new_data.sort_values(by=cols_to_compare).reset_index(
                    drop=True
                )

                if len(current_data) != len(new_data_sorted):
                    return (
                        False,
                        f"عدد الصفوف مختلف ({len(current_data)} مقابل {len(new_data_sorted)})",
                    )

                try:
                    pd.testing.assert_frame_equal(
                        current_data[cols_to_compare],
                        new_data_sorted[cols_to_compare],
                        check_dtype=False,
                        atol=0.001,
                    )
                    return True, "البيانات متطابقة تمامًا."
                except AssertionError as e:
                    return False, f"البيانات مختلفة: {str(e)}"

        except Exception as e:
            logger.error(f"فشل في تحليل البيانات المكررة: {str(e)}", exc_info=True)
            return False, f"خطأ في التحليل: {str(e)}"

    def get_daily_update_count(self) -> int:
        try:
            # `scrape_date` is a timestamptz, so one `AT TIME ZONE 'Africa/Cairo'`
            # is the whole conversion. The old expression converted to UTC and then
            # reinterpreted that wall time as Cairo, which moved a session stored
            # 19/12 22:00Z to 18/12 and read 0 on a day that had a fetch.
            today_str = cairo_now().strftime("%Y-%m-%d")
            with self._get_connection() as conn:
                query = text(f"""
                    SELECT COUNT(DISTINCT "{C.DATE_COLUMN_NAME}")
                    FROM "{C.TABLE_NAME}"
                    WHERE DATE("{C.DATE_COLUMN_NAME}" AT TIME ZONE 'Africa/Cairo') = :today
                """)
                result = conn.execute(query, {"today": today_str}).fetchone()
                return result[0] if result else 0
        except Exception as e:
            logger.error(f"فشل في حساب عدد التحديثات اليومية: {str(e)}", exc_info=True)
            return 0
