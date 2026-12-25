# db_manager.py
import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd
import pytz
import streamlit as st
from sqlalchemy import create_engine, text

import constants as C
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

PostgresDBManager = None
try:
    from postgres_manager import PostgresDBManager
except ImportError:
    pass

logging.basicConfig(
    level=logging.INFO, format="%(asctime)s - %(levelname)s - %(message)s"
)
logger = logging.getLogger(__name__)

# استخدام مسار مطلق بناءً على موقع الملف
PROJECT_ROOT = Path(__file__).resolve().parent
DATA_DIR = PROJECT_ROOT / "data"

if not os.path.exists(DATA_DIR):
    os.makedirs(DATA_DIR)


class SQLiteDBManager(HistoricalDataStore):
    #: True when this is the local copy the app falls back to while PostgreSQL
    #: is unreachable. A destructive admin action must not run against it: it
    #: would empty a stale local file and report success while Neon is untouched.
    is_fallback = True

    def __init__(self, db_filename: str = C.DB_FILENAME):
        self.db_filename = db_filename

        # فحص إذا كان اسم الملف هو ':memory:'
        if db_filename == ":memory:":
            self.db_path = db_filename
        else:
            self.db_path = DATA_DIR / db_filename

        db_uri = f"sqlite:///{self.db_path}"
        # تكوين مُحسّن لـ SQLite
        connect_args = {
            "check_same_thread": False,
            "timeout": 30,  # زيادة المهلة الزمنية
        }

        # إعدادات أداء مُحسّنة
        engine_args = {
            "pool_size": 10,
            "pool_recycle": 3600,
            "connect_args": connect_args,
            "echo": False,  # تعطيل التسجيل للإنتاج
        }

        # تكوين PRAGMA لتحسين الأداء
        def set_pragma(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA cache_size=-20000")
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA temp_store=MEMORY")
            cursor.execute("PRAGMA auto_vacuum=INCREMENTAL")
            cursor.close()

        from sqlalchemy import event

        self.engine = create_engine(db_uri, **engine_args)
        event.listen(self.engine, "connect", set_pragma)

        self._init_db()

    def _init_db(self) -> None:
        try:
            with self.engine.connect() as conn:
                conn.execute(text(f"""
                    CREATE TABLE IF NOT EXISTS "{C.TABLE_NAME}" (
                        "{C.TENOR_COLUMN_NAME}" INTEGER NOT NULL,
                        "{C.YIELD_COLUMN_NAME}" REAL NOT NULL,
                        "{C.SESSION_DATE_COLUMN_NAME}" TEXT NOT NULL,
                        "{C.DATE_COLUMN_NAME}" DATETIME NOT NULL,
                        PRIMARY KEY ("{C.TENOR_COLUMN_NAME}", "{C.SESSION_DATE_COLUMN_NAME}")
                    )
                """))

                conn.execute(text(f"""
                    CREATE INDEX IF NOT EXISTS idx_session_date ON "{C.TABLE_NAME}" (
                        SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 7, 4),
                        SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 4, 2),
                        SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 1, 2)
                    )
                """))

                conn.execute(text(f"""
                    CREATE INDEX IF NOT EXISTS idx_date ON "{C.TABLE_NAME}" ("{C.DATE_COLUMN_NAME}")
                """))

                conn.execute(text(f"""
                    CREATE INDEX IF NOT EXISTS idx_tenor ON "{C.TABLE_NAME}" ("{C.TENOR_COLUMN_NAME}")
                """))

                conn.commit()
                logger.info("✅ Database and indexes initialized successfully.")
        except Exception as e:
            logger.error(f"Database initialization failed: {e}", exc_info=True)
            raise

    def save_data(self, df: pd.DataFrame) -> None:
        if df.empty:
            logger.warning("⚠️ لا توجد بيانات للحفظ.")
            return

        df_to_save = df.copy()
        if "session_date_dt" in df_to_save.columns:
            df_to_save.drop(columns=["session_date_dt"], inplace=True)

        # التحقق من صحة التواريخ قبل الحفظ
        if C.DATE_COLUMN_NAME in df_to_save.columns:
            # تحويل التواريخ إلى datetime للفحص
            date_series = pd.to_datetime(
                df_to_save[C.DATE_COLUMN_NAME], errors="coerce"
            )

            # التحقق من وجود تواريخ غير صالحة (1970-01-01)
            invalid_dates = date_series.dt.year == 1970
            if invalid_dates.any():
                logger.warning(
                    f"⚠️ تم العثور على {invalid_dates.sum()} سجل بتاريخ غير صالح (1970)، سيتم إزالته"
                )
                df_to_save = df_to_save[~invalid_dates]

                if df_to_save.empty:
                    logger.error(
                        "❌ لا توجد بيانات صالحة للحفظ بعد إزالة التواريخ غير الصالحة"
                    )
                    return

            # تحويل التواريخ إلى نص للحفظ
            df_to_save[C.DATE_COLUMN_NAME] = df_to_save[C.DATE_COLUMN_NAME].astype(str)

        # حذف جميع الصفوف الخاصة بكل session_date في الدفعة الجديدة قبل الحفظ
        session_dates = df_to_save[C.SESSION_DATE_COLUMN_NAME].unique().tolist()
        incoming = {
            str(sd): set(
                int(t)
                for t in df_to_save[df_to_save[C.SESSION_DATE_COLUMN_NAME] == sd][
                    C.TENOR_COLUMN_NAME
                ]
            )
            for sd in session_dates
        }
        try:
            with self.engine.begin() as conn:
                # القراءة والحماية والحذف في نفس الـ transaction: مفيش نافذة بين
                # الفحص والمسح يكتب فيها كاتب تاني، والاستثناء بيرجع كل حاجة.
                stored: dict = {}
                rows = conn.execute(
                    text(
                        f'SELECT "{C.SESSION_DATE_COLUMN_NAME}", "{C.TENOR_COLUMN_NAME}" '
                        f'FROM "{C.TABLE_NAME}"'
                    )
                )
                for session_value, tenor_value in rows:
                    stored.setdefault(str(session_value), set()).add(int(tenor_value))
                guard_partial_write(stored, incoming)
                # نفس قاعدة PostgreSQL: تاريخ الإصدار بيتحفظ قبل الحذف ويترجع
                # على الصفوف الجديدة في نفس المعاملة.
                kept_issues = kept_issue_dates(
                    conn,
                    C.TABLE_NAME,
                    C.SESSION_DATE_COLUMN_NAME,
                    C.TENOR_COLUMN_NAME,
                )
                # حذف الصفوف القديمة لكل session_date (باستخدام placeholders مسماة)
                placeholders = ",".join(
                    [f":session_date_{i}" for i in range(len(session_dates))]
                )
                delete_sql = f'DELETE FROM "{C.TABLE_NAME}" WHERE "{C.SESSION_DATE_COLUMN_NAME}" IN ({placeholders})'
                delete_params = {
                    f"session_date_{i}": v for i, v in enumerate(session_dates)
                }
                conn.execute(text(delete_sql), delete_params)
                # حفظ الصفوف الجديدة
                records = df_to_save.to_dict("records")
                conn.execute(
                    text(f"""
                        INSERT INTO \"{C.TABLE_NAME}\"
                        (\"{C.TENOR_COLUMN_NAME}\", \"{C.YIELD_COLUMN_NAME}\",
                         \"{C.SESSION_DATE_COLUMN_NAME}\", \"{C.DATE_COLUMN_NAME}\")
                        VALUES (:tenor, :yield, :session_date, :scrape_date)
                        """),
                    records,
                )
                restore_issue_dates(
                    conn,
                    C.TABLE_NAME,
                    C.SESSION_DATE_COLUMN_NAME,
                    C.TENOR_COLUMN_NAME,
                    kept_issues,
                )

            logger.info(f"💾 {len(df_to_save)} سجل تم حفظه في SQLite.")
        except PartialScrapeError as e:
            alarm_partial_scrape(e)  # تنبيه واحد في اليوم، والكتابة اتلغت (rollback)
            raise
        except Exception as e:
            logger.error(f"Failed to save data to database: {e}", exc_info=True)
            # مهم: لازم الفشل يوصل للمتصل (زي PostgreSQL). لو اتبلع، التحديث كان هيبان نجح وعداد الفشل يتصفّر.
            raise

    def load_latest_data(
        self,
    ) -> Tuple[pd.DataFrame, Tuple[Optional[str], Optional[str]]]:
        try:
            # الآجال الحالية تُستنتج من البيانات نفسها (أحدث جلسة لكل أجل بعد توحيده)
            query = f"""
                SELECT
                    t."{C.TENOR_COLUMN_NAME}",
                    t."{C.YIELD_COLUMN_NAME}",
                    t."{C.SESSION_DATE_COLUMN_NAME}",
                    (SELECT MAX("{C.DATE_COLUMN_NAME}") FROM "{C.TABLE_NAME}") as max_scrape_date
                FROM "{C.TABLE_NAME}" t
            """
            df = pd.read_sql_query(query, self.engine)
            if not df.empty:
                _max = df["max_scrape_date"].iloc[0]
                df = latest_active_rows(
                    df, C.TENOR_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME
                )
                df["max_scrape_date"] = _max

            if not df.empty:
                # التحقق من أن التاريخ صالح وليس 1970-01-01
                max_scrape_date = df["max_scrape_date"].iloc[0]

                # التحقق من أن التاريخ ليس None أو NaT
                if pd.isna(max_scrape_date):
                    logger.warning("⚠️ تاريخ الاستخراج غير صالح (None/NaT)")
                    return pd.DataFrame(), ("البيانات الأولية", None)

                last_update_dt_utc = pd.to_datetime(max_scrape_date)

                # التحقق من أن التاريخ ليس 1970-01-01 (Unix epoch)
                if last_update_dt_utc.year == 1970:
                    logger.warning("⚠️ تاريخ الاستخراج غير صالح (1970-01-01)")
                    return pd.DataFrame(), ("البيانات الأولية", None)

                cairo_tz = pytz.timezone(C.TIMEZONE)

                if last_update_dt_utc.tzinfo is None:
                    last_update_dt_utc = last_update_dt_utc.tz_localize("UTC")

                last_update_dt_cairo = last_update_dt_utc.astimezone(cairo_tz)
                last_update_date = last_update_dt_cairo.strftime("%Y-%m-%d")
                last_update_time = last_update_dt_cairo.strftime("%I:%M %p")

                df = df.drop(columns=["max_scrape_date"])
                return df, (last_update_date, last_update_time)

            return pd.DataFrame(), ("البيانات الأولية", None)
        except Exception as e:
            logger.warning(
                f"Could not load latest data (table might be empty): {e}", exc_info=True
            )
            return pd.DataFrame(), ("البيانات الأولية", None)

    def load_all_historical_data(self) -> pd.DataFrame:
        df = self._load_all_historical_data_raw()
        return normalize_tenor_column(
            df, C.TENOR_COLUMN_NAME, C.SESSION_DATE_COLUMN_NAME
        )

    def _load_all_historical_data_raw(self) -> pd.DataFrame:
        try:
            chunk_size = 5000
            all_dfs = []
            offset = 0

            while True:
                query = text(f"""
                    SELECT * FROM "{C.TABLE_NAME}"
                    ORDER BY "{C.DATE_COLUMN_NAME}" DESC
                    LIMIT {chunk_size} OFFSET {offset}
                """)

                chunk_df = pd.read_sql_query(query, self.engine)
                # عمود تاريخ الإصدار للمطابقة وكشف الفجوات بس، مش جزء من بيانات العرض
                chunk_df = chunk_df.drop(columns=[ISSUE_DATE_COLUMN], errors="ignore")

                if chunk_df.empty:
                    break

                all_dfs.append(chunk_df)
                offset += chunk_size

            if all_dfs:
                return pd.concat(all_dfs)
            return pd.DataFrame()
        except Exception as e:
            logger.error(f"Failed to load historical  {e}", exc_info=True)
            return pd.DataFrame()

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
            with self.engine.connect() as conn:
                query = text(f"""
                    SELECT "{C.SESSION_DATE_COLUMN_NAME}"
                    FROM "{C.TABLE_NAME}"
                    ORDER BY
                        strftime('%Y-%m-%d',
                            SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 7, 4) || '-' ||
                            SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 4, 2) || '-' ||
                            SUBSTR("{C.SESSION_DATE_COLUMN_NAME}", 1, 2)
                        ) DESC
                    LIMIT 1;
                    """)
                result = conn.execute(query).fetchone()
                return result[0] if result else None
        except Exception as e:
            logger.error(f"Failed to get latest session date: {e}", exc_info=True)
            return None

    def detect_data_gaps(self) -> List[Dict[str, Any]]:
        try:
            with self.engine.connect() as conn:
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
            with self.engine.connect() as conn:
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
            today_iso = cairo_now().strftime("%Y-%m-%d")

            with self.engine.connect() as conn:
                # العدّ بوقت الكتابة (scrape_date) مش بتاريخ الجلسة: تاريخ الجلسة
                # يوم عطاء، فكان العدّ بيرجع صفر دايمًا حتى بعد تحديث ناجح.
                query = text(f"""
                    SELECT COUNT(DISTINCT "{C.DATE_COLUMN_NAME}")
                    FROM "{C.TABLE_NAME}"
                    WHERE date("{C.DATE_COLUMN_NAME}") = :today
                    """)
                result = conn.execute(query, {"today": today_iso}).fetchone()
                return result[0] if result else 0
        except Exception as e:
            logger.error(f"فشل في حساب عدد التحديثات اليومية: {str(e)}", exc_info=True)
            return 0

    def clear_all_data(self) -> None:
        try:
            with self.engine.begin() as conn:
                conn.execute(text(f'DELETE FROM "{C.TABLE_NAME}"'))
            logger.info(f"🗑️ تم مسح جميع البيانات من الجدول: {C.TABLE_NAME}")
        except Exception as e:
            logger.error(f"❌ فشل في مسح البيانات من SQLite: {str(e)}", exc_info=True)
            raise


@st.cache_resource(show_spinner=False)
def _postgres_manager_cached() -> Tuple[HistoricalDataStore, str]:
    """PostgreSQL بس لما ينجح. الفشل مابيتخزنش، فالطلب اللي بعده بيجرب تاني."""
    return PostgresDBManager(), "PostgreSQL"


@st.cache_resource(show_spinner=False)
def _sqlite_manager_cached(db_filename: str) -> Tuple[HistoricalDataStore, str]:
    return SQLiteDBManager(db_filename), "SQLite"


def get_db_manager(
    db_filename: str = C.DB_FILENAME,
) -> Tuple[HistoricalDataStore, str]:
    """
    اختيار مدير قاعدة البيانات وإرجاع اسمه.

    الكاش على النجاح بس: قبل كده أول فشل اتصال بـNeon كان بيتخزن كـSQLite لآخر
    عمر العملية، فالتطبيق يفضل يقرا النسخة القديمة في صمت لحد ما حد يعيد التشغيل.
    دلوقتي كل طلب بيجرب PostgreSQL تاني، والفشل بيرجع SQLite للطلب ده بس.
    """
    # 1. محاولة تهيئة PostgreSQL
    if PostgresDBManager and os.environ.get("POSTGRES_URI"):
        try:
            manager, message = _postgres_manager_cached()
            logger.info(f"📊 استخدام قاعدة البيانات {message} (رئيسي)")
            return manager, message
        except Exception as e:
            logger.warning(
                f"⚠️ فشل الاتصال بقاعدة بيانات PostgreSQL: {e}. "
                "سيتم استخدام SQLite لهذا الطلب فقط، والطلب التالي سيعيد المحاولة."
            )

    # 2. في حالة عدم وجود POSTGRES_URI أو فشل الاتصال، يتم استخدام SQLite
    try:
        manager, message = _sqlite_manager_cached(db_filename)
        logger.info(f"📊 استخدام قاعدة البيانات {message} المحلية (احتياطي)")
        return manager, message
    except Exception as e:
        logger.error(f"❌ فشل تهيئة SQLiteDBManager: {e}", exc_info=True)
        raise RuntimeError("لا يمكن العثور على مدير قاعدة بيانات مناسب") from e


def _clear_db_manager_cache() -> None:
    """تفريغ كاش اختيار القاعدة (بيستخدمه الاختبار وإعادة التحميل)."""
    _postgres_manager_cached.clear()
    _sqlite_manager_cached.clear()


get_db_manager.clear = _clear_db_manager_cache
