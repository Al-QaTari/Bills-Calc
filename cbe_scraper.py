# cbe_scraper.py
import asyncio
import logging
import os
import platform
import re
import subprocess
import sys
import threading
from contextlib import contextmanager
from io import StringIO
from typing import Callable, List, Optional, Tuple

import pandas as pd
import redis

from scrape_guards import PartialScrapeError
from timeutil import cairo_now

# استيرادات محسنة مع معالجة أخطاء Windows
try:
    from playwright.async_api import async_playwright

    PLAYWRIGHT_AVAILABLE = True
except ImportError as e:
    print(f"⚠️ تحذير: Playwright غير مثبت - {e}")
    PLAYWRIGHT_AVAILABLE = False

try:
    from bs4 import BeautifulSoup

    BS4_AVAILABLE = True
except ImportError:
    print("⚠️ تحذير: BeautifulSoup غير مثبت")
    BS4_AVAILABLE = False

try:
    import constants as C
    from backoff_retry import backoff_retry
    from enhanced_cache import EnhancedCache
    from treasury_core.ports import HistoricalDataStore, YieldDataSource
except ImportError as e:
    print(f"⚠️ تحذير: مكتبة مفقودة - {e}")

logger = logging.getLogger(__name__)


_CHROMIUM_LOCK = threading.Lock()
_CHROMIUM_READY = False


def ensure_chromium_installed(force: bool = False) -> bool:
    """يتأكد من وجود متصفح Chromium الخاص بـ Playwright، ويثبّته مرة واحدة إن لم يكن موجودًا.

    مهم على Streamlit Cloud: لا يوجد ترمنال، فالتثبيت يتم من الكود بنفس المستخدم
    الذي يشغّل التطبيق. النتيجة True إذا المتصفح جاهز.
    """
    global _CHROMIUM_READY
    if _CHROMIUM_READY and not force:
        return True
    with _CHROMIUM_LOCK:
        if _CHROMIUM_READY and not force:
            return True
        if not PLAYWRIGHT_AVAILABLE:
            return False
        try:
            if not force:
                from playwright.sync_api import sync_playwright

                with sync_playwright() as pw:
                    if os.path.exists(pw.chromium.executable_path):
                        _CHROMIUM_READY = True
                        return True
        except Exception as e:  # الفحص فقط، نكمل للتثبيت
            logger.warning(f"تعذر فحص متصفح Chromium: {e}")
        try:
            logger.info("⬇️ جاري تثبيت متصفح Chromium (مرة واحدة)...")
            result = subprocess.run(
                [sys.executable, "-m", "playwright", "install", "chromium"],
                capture_output=True,
                text=True,
                timeout=600,
            )
            if result.returncode != 0:
                logger.error(f"❌ فشل تثبيت Chromium: {result.stderr[-500:]}")
                return False
            _CHROMIUM_READY = True
            logger.info("✅ تم تثبيت Chromium")
            return True
        except Exception as e:
            logger.error(f"❌ فشل تثبيت Chromium: {e}")
            return False


@contextmanager
def suppress_output():
    """
    Context manager to redirect stdout and stderr to devnull.
    """
    old_stdout = sys.stdout
    old_stderr = sys.stderr
    devnull = open(os.devnull, "w")
    sys.stdout = devnull
    sys.stderr = devnull
    try:
        yield
    finally:
        sys.stdout = old_stdout
        sys.stderr = old_stderr
        devnull.close()


SCRAPE_READABLE = "READABLE"
SCRAPE_NOT_PUBLISHED = "NOT_PUBLISHED"
SCRAPE_LAYOUT_CHANGED = "LAYOUT_CHANGED"


def _build_soup(page_source: str):
    """تحليل واحد للصفحة: نفس الـ soup بيتستخدم في التصنيف والتحليل."""
    try:
        return BeautifulSoup(page_source, "lxml")
    except Exception:  # noqa: BLE001
        return BeautifulSoup(page_source, "html.parser")


def _header_cells(table):
    """(خلايا رأس الجدول، صف الرأس لو كان td) — th لو موجودة، وإلا أول صف.

    صفحة البنك المركزي بستخدم th، لكن مش مضمون في أي تعديل جاي، والفرق بين
    «رؤوس مش أرقام» و«مفيش رؤوس خالص» هو الفرق بين تنبيه عطل وسكوت.
    """
    th_cells = table.find_all("th")
    if th_cells:
        return [c.get_text(strip=True) for c in th_cells], None
    first_row = table.find("tr")
    if first_row is None:
        return [], None
    return [c.get_text(strip=True) for c in first_row.find_all("td")], first_row


def classify_results_page(page_source: str, soup=None) -> Tuple[str, str]:
    """تصنيف صفحة النتائج من شكل جدولها، مش من عدد الصفوف لوحده.

    «العلامات موجودة وصفر صفوف» بتوصف حالتين مختلفتين تمامًا: صفحة لسه ما نزلتش
    نتائج (عادي، تسكت) وصفحة اتغير شكلها (عطل، تنبه مرة). الفرق هنا في الشكل:
    رؤوس أعمدة أرقام آجال + صفوف موجودة = مقروءة، رؤوس مش أرقام = اتغيرت.
    """
    if not BS4_AVAILABLE:
        return SCRAPE_LAYOUT_CHANGED, "BeautifulSoup غير متوفر، فمش ممكن نقرأ الصفحة."

    if soup is None:
        soup = _build_soup(page_source)

    headers = soup.find_all(
        lambda tag: tag.name == "h2" and "النتائج" in tag.get_text()
    )
    if not headers:
        return (
            SCRAPE_LAYOUT_CHANGED,
            "رأس «النتائج» مش موجود في الصفحة، مع إن العلامات الأساسية موجودة.",
        )
    table = headers[0].find_next("table")
    if table is None:
        return SCRAPE_NOT_PUBLISHED, "مفيش جدول نتائج تحت العنوان لسه."
    header_cells, header_row = _header_cells(table)
    tenor_columns = [c for c in header_cells if re.fullmatch(r"\d+", c or "")]
    body_rows = [
        tr for tr in table.find_all("tr") if tr is not header_row and tr.find_all("td")
    ]
    if not tenor_columns:
        return (
            SCRAPE_LAYOUT_CHANGED,
            "رؤوس الجدول مش أعمدة آجال رقمية. المتوقع أرقام آجال مثل 91/182/273/364، "
            f"والموجود: {' | '.join(header_cells) or 'مفيش رؤوس'}.",
        )
    if not body_rows:
        return SCRAPE_NOT_PUBLISHED, "الجدول موجود بأعمدة صح لكن من غير صفوف نتائج بعد."
    return SCRAPE_READABLE, ""


class CbeScraper(YieldDataSource):
    def __init__(self):
        self.redis_client = None
        self.is_windows = platform.system() == "Windows"

        # التحقق من توفر المكتبات المطلوبة
        if not PLAYWRIGHT_AVAILABLE:
            logger.error(
                "❌ Playwright غير مثبت. قم بتشغيل: pip install playwright && playwright install chromium"
            )

        if not BS4_AVAILABLE:
            logger.error(
                "❌ BeautifulSoup غير مثبت. قم بتشغيل: pip install beautifulsoup4 lxml"
            )

        # إعداد Redis
        redis_uri = os.environ.get("AIVEN_REDIS_URI")
        if redis_uri:
            try:
                self.redis_client = redis.from_url(redis_uri, socket_timeout=10)
                # اختبار الاتصال
                self.redis_client.ping()
                logger.info("✅ Redis client initialized successfully.")
            except Exception as e:
                logger.error(f"❌ Failed to initialize Redis client: {str(e)}")
                self.redis_client = None
        else:
            logger.warning("⚠️ AIVEN_REDIS_URI not set. Redis caching is disabled.")

        # إنشاء آلية التخزين المؤقت المحسنة
        try:
            self.cache = EnhancedCache(
                redis_client=self.redis_client,
                key_prefix="cbe_yields",
                base_ttl_seconds=6 * 60 * 60,  # 6 ساعات
                max_ttl_seconds=24 * 60 * 60,  # 24 ساعة
            )
        except Exception as e:
            logger.error(f"❌ فشل إنشاء نظام التخزين المؤقت: {e}")
            self.cache = None

    last_page_state: str = ""
    last_page_reason: str = ""

    def _verify_page_structure(self, page_source: str) -> None:
        """التحقق من هيكل الصفحة: علامة أساسية ناقصة = RuntimeError (مفيش ابتلاع للخطأ)."""
        essential_markers = getattr(
            C, "ESSENTIAL_TEXT_MARKERS", ["النتائج", "تاريخ الجلسة", "المقبولة"]
        )

        for marker in essential_markers:
            if marker not in page_source:
                raise RuntimeError(
                    f"Page structure verification failed! Marker '{marker}' not found."
                )

    def _parse_cbe_html(self, page_source: str, soup=None) -> Optional[pd.DataFrame]:
        """تحليل HTML وإستخراج البيانات"""
        if not BS4_AVAILABLE:
            logger.error("❌ BeautifulSoup غير متوفر للتحليل")
            return None

        if soup is None:
            try:
                soup = _build_soup(page_source)
            except Exception as e:  # noqa: BLE001
                logger.error(f"❌ فشل تحليل HTML: {e}")
                return None

        try:
            # البحث عن رؤوس النتائج
            results_headers = soup.find_all(
                lambda tag: tag.name == "h2" and "النتائج" in tag.get_text()
            )

            if not results_headers:
                logger.warning("⚠️ لم يتم العثور على رؤوس النتائج")
                return None

            all_dataframes = []

            for header in results_headers:
                try:
                    dates_table = header.find_next("table")
                    if not dates_table:
                        logger.warning(
                            "⚠️ قسم نتائج من غير جدول تواريخ — القسم ده مش هيتحلل"
                        )
                        continue

                    dates_df = pd.read_html(StringIO(str(dates_table)))[0]
                    tenors = (
                        pd.to_numeric(dates_df.columns[1:], errors="coerce")
                        .dropna()
                        .astype(int)
                        .tolist()
                    )

                    session_dates_row = dates_df[dates_df.iloc[:, 0] == "تاريخ الجلسة"]
                    if session_dates_row.empty or not tenors:
                        logger.warning(
                            "⚠️ قسم من غير صف «تاريخ الجلسة» أو من غير أعمدة آجال — "
                            "القسم ده مش هيتحلل"
                        )
                        continue

                    session_dates = session_dates_row.iloc[
                        0, 1 : len(tenors) + 1
                    ].tolist()

                    # إنشاء DataFrame للتواريخ والآجال
                    tenor_col = getattr(C, "TENOR_COLUMN_NAME", "tenor")
                    session_date_col = getattr(
                        C, "SESSION_DATE_COLUMN_NAME", "session_date"
                    )

                    dates_tenors_df = pd.DataFrame(
                        {
                            tenor_col: tenors,
                            session_date_col: session_dates,
                        }
                    )

                    # البحث عن جدول العروض المقبولة
                    accepted_bids_keyword = getattr(
                        C, "ACCEPTED_BIDS_KEYWORD", "المقبولة"
                    )
                    accepted_bids_header = header.find_next(
                        lambda tag, keyword=accepted_bids_keyword: tag.name
                        in ["p", "strong"]
                        and keyword in tag.get_text()
                    )

                    if not accepted_bids_header:
                        logger.warning(
                            "⚠️ قسم من غير عنوان «العروض المقبولة» — القسم ده مش هيتحلل"
                        )
                        continue

                    yields_table = accepted_bids_header.find_next("table")
                    if not yields_table:
                        logger.warning(
                            "⚠️ عنوان «العروض المقبولة» من غير جدول عوائد — "
                            "القسم ده مش هيتحلل"
                        )
                        continue

                    yields_df_raw = pd.read_html(StringIO(str(yields_table)))[0]
                    yields_df_raw.columns = ["البيان"] + tenors

                    yield_anchor_text = getattr(C, "YIELD_ANCHOR_TEXT", "العائد")
                    yield_row = yields_df_raw[
                        yields_df_raw.iloc[:, 0].str.contains(
                            yield_anchor_text, na=False
                        )
                    ]

                    if yield_row.empty:
                        logger.warning(
                            "⚠️ جدول العوائد من غير صف «متوسط العائد المرجح» — "
                            "القسم ده مش هيتحلل"
                        )
                        continue

                    yield_series = yield_row.iloc[0, 1:].astype(float)
                    yield_col = getattr(C, "YIELD_COLUMN_NAME", "yield")
                    yield_series.name = yield_col

                    section_df = dates_tenors_df.join(yield_series, on=tenor_col)

                    if not section_df[yield_col].isnull().any():
                        all_dataframes.append(section_df)

                except Exception as e:
                    logger.warning(f"⚠️ خطأ في معالجة قسم: {e}")
                    continue

            if not all_dataframes:
                logger.warning("⚠️ لم يتم العثور على بيانات صالحة")
                return None

            final_df = pd.concat(all_dataframes, ignore_index=True)

            # معالجة التواريخ
            try:
                # تحويل التواريخ من تنسيق dd/mm/yyyy إلى datetime
                final_df["session_date_dt"] = pd.to_datetime(
                    final_df[session_date_col], format="%d/%m/%Y", errors="coerce"
                )

                # التحقق من وجود تواريخ صالحة
                if final_df["session_date_dt"].isna().all():
                    logger.error("❌ جميع التواريخ غير صالحة!")
                    return None

                # إزالة الصفوف التي تحتوي على تواريخ غير صالحة
                final_df = final_df.dropna(subset=["session_date_dt"])

                if final_df.empty:
                    logger.error(
                        "❌ لا توجد بيانات صالحة بعد إزالة التواريخ غير الصالحة"
                    )
                    return None

                date_col = getattr(C, "DATE_COLUMN_NAME", "date")

                # تحويل التواريخ إلى UTC مع معالجة أفضل للأخطاء
                try:
                    final_df[date_col] = (
                        final_df["session_date_dt"]
                        .dt.tz_localize(
                            "Africa/Cairo", ambiguous="NaT", nonexistent="shift_forward"
                        )
                        .dt.tz_convert("UTC")
                    )
                except Exception as tz_error:
                    logger.warning(f"⚠️ خطأ في تحويل المنطقة الزمنية: {tz_error}")
                    # استخدام UTC مباشرة إذا فشل التحويل
                    final_df[date_col] = final_df["session_date_dt"].dt.tz_localize(
                        "UTC"
                    )

                final_df = (
                    final_df.sort_values("session_date_dt", ascending=False)
                    .drop_duplicates(subset=[tenor_col])
                    .sort_values(by=tenor_col)
                )

                logger.info(f"✅ تم معالجة {len(final_df)} سجل بتاريخ صحيح")

                # التحقق النهائي من صحة التواريخ قبل الإرجاع
                if date_col in final_df.columns:
                    invalid_dates = final_df[date_col].dt.year == 1970
                    if invalid_dates.any():
                        logger.error(
                            f"❌ تم العثور على {invalid_dates.sum()} سجل بتاريخ غير صالح (1970)"
                        )
                        # إزالة السجلات ذات التواريخ غير الصالحة
                        final_df = final_df[~invalid_dates]
                        if final_df.empty:
                            logger.error(
                                "❌ لا توجد بيانات صالحة بعد إزالة التواريخ غير الصالحة"
                            )
                            return None
                        logger.info(f"✅ تم الاحتفاظ بـ {len(final_df)} سجل صالح")

            except Exception as e:
                logger.error(f"❌ خطأ في معالجة التواريخ: {e}")
                return None

            return final_df

        except Exception as e:
            logger.error(f"❌ خطأ حرج في تحليل البيانات: {e}", exc_info=True)
            return None

    async def _get_browser_args(self) -> List[str]:
        """الحصول على معاملات المتصفح المناسبة للنظام"""
        base_args = [
            "--disable-dev-shm-usage",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-gpu",
            "--disable-software-rasterizer",
            "--disable-web-security",
            "--disable-features=VizDisplayCompositor",
        ]

        if self.is_windows:
            # معاملات إضافية لـ Windows
            base_args.extend(
                [
                    "--disable-background-timer-throttling",
                    "--disable-backgrounding-occluded-windows",
                    "--disable-renderer-backgrounding",
                    "--disable-field-trial-config",
                    "--disable-ipc-flooding-protection",
                ]
            )

        return base_args

    async def _wait_for_table_ready(self, page, timeout_seconds: float) -> None:
        """
        ينتظر لحد ما صفوف الجدول تظهر وعدد الصفوف والنص يثبتوا (مرتين متتاليتين)، بدل
        networkidle وانتظار ثابت ثانيتين. لو حصل أي مشكلة بيرجع للانتظار الثابت القديم
        (ثانيتين) فالنتيجة متقلش عن الأول.
        """
        try:
            await page.wait_for_function(
                "() => document.querySelectorAll('table tr td').length > 0",
                timeout=timeout_seconds * 1000,
            )
            last = None
            stable = 0
            deadline = asyncio.get_event_loop().time() + 4.0
            while asyncio.get_event_loop().time() < deadline:
                sig = await page.evaluate(
                    "() => { const t = document.querySelectorAll('table'); "
                    "return t.length + ':' + Array.from(t).map(x => x.innerText.length).join(',') }"
                )
                stable = stable + 1 if sig == last else 0
                last = sig
                if stable >= 2:
                    return
                await asyncio.sleep(0.25)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"⚠️ تعذر انتظار ثبات الجدول، انتظار ثابت بدلًا منه: {e}")
            await asyncio.sleep(2)

    @backoff_retry(
        max_retries=3,
        base_delay=5.0,
        max_delay=60.0,
        jitter=True,
        exceptions_to_catch=(Exception,),
        on_retry_callback=lambda retry, delay, ex: logger.warning(
            f"إعادة محاولة الاستخراج {retry} بعد {delay:.1f} ثانية. السبب: {str(ex)}"
        ),
    )
    async def _scrape_from_web_async(self) -> Optional[pd.DataFrame]:
        """استخراج البيانات من موقع البنك المركزي باستخدام Playwright مع دعم محسن لـ Windows"""

        if not PLAYWRIGHT_AVAILABLE:
            logger.error("❌ Playwright غير متوفر")
            return None

        logger.info("🚀 جاري استخراج البيانات من موقع البنك المركزي...")

        # تثبيت Chromium تلقائيًا إن كان غير موجود (Streamlit Cloud)
        await asyncio.to_thread(ensure_chromium_installed)

        browser = None
        context = None
        page = None

        try:
            # إخفاء مخرجات Playwright المزعجة
            with suppress_output():
                async with async_playwright() as p:
                    try:
                        # إعداد المتصفح بخيارات محسنة لـ Windows
                        browser_args = await self._get_browser_args()

                        browser = await p.chromium.launch(
                            headless=True,
                            args=browser_args,
                            timeout=(
                                60000 if self.is_windows else 30000
                            ),  # مهلة أطول على Windows
                        )

                        # إعداد السياق والصفحة
                        user_agent = getattr(
                            C,
                            "USER_AGENT",
                            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                        )

                        context = await browser.new_context(
                            user_agent=user_agent,
                            viewport={"width": 1366, "height": 768},
                            locale="ar-EG",
                        )

                        page = await context.new_page()

                        # تعيين معالجات الأخطاء
                        page.on(
                            "pageerror",
                            lambda err: logger.error(f"خطأ في الصفحة: {err}"),
                        )

                        if logger.isEnabledFor(logging.DEBUG):
                            page.on(
                                "console",
                                lambda msg: logger.debug(
                                    f"رسالة من المتصفح: {msg.text}"
                                ),
                            )

                        # الحصول على URL من المتغيرات
                        cbe_url = getattr(
                            C,
                            "CBE_DATA_URL",
                            "https://www.cbe.org.eg/ar/monetary-policy/treasury-bills-and-bonds",
                        )

                        # الانتقال إلى الصفحة مع معالجة محسنة للمهلة الزمنية
                        timeout_seconds = getattr(C, "SCRAPER_TIMEOUT_SECONDS", 30)
                        if self.is_windows:
                            timeout_seconds = min(
                                timeout_seconds * 2, 60
                            )  # مضاعفة المهلة على Windows

                        logger.info(f"🌐 الانتقال إلى: {cbe_url}")

                        response = await page.goto(
                            cbe_url,
                            timeout=timeout_seconds * 1000,
                            wait_until="domcontentloaded",
                        )

                        # التحقق من حالة الاستجابة
                        if not response or not response.ok:
                            error_msg = f"فشل طلب الصفحة: {response.status if response else 'لا استجابة'}"
                            logger.error(error_msg)
                            raise RuntimeError(error_msg)

                        logger.info(
                            f"✅ تم تحميل الصفحة بنجاح (حالة: {response.status})"
                        )

                        # انتظار تحميل الجداول
                        try:
                            await page.wait_for_selector(
                                "table", timeout=timeout_seconds * 1000, state="visible"
                            )
                            logger.info("✅ تم العثور على الجداول في الصفحة")
                        except Exception as e:
                            logger.warning(f"⚠️ تحذير: لم يتم العثور على جداول: {e}")

                        # بدل انتظار ثابت (networkidle + sleep 2): ننتظر لحد ما صفوف الجدول تظهر وتثبت
                        await self._wait_for_table_ready(page, timeout_seconds)

                        # أخذ لقطة شاشة للتوثيق (في وضع التصحيح)
                        if os.environ.get("DEBUG", "").lower() in ["true", "1"]:
                            try:
                                debug_dir = "debug"
                                os.makedirs(debug_dir, exist_ok=True)
                                screenshot_path = os.path.join(
                                    debug_dir,
                                    f"cbe_page_{int(asyncio.get_event_loop().time())}.png",
                                )
                                await page.screenshot(
                                    path=screenshot_path, full_page=True
                                )
                                logger.debug(
                                    f"📸 تم حفظ لقطة شاشة في {screenshot_path}"
                                )
                            except Exception as ss_err:
                                logger.debug(f"⚠️ فشل أخذ لقطة شاشة: {ss_err}")

                        # الحصول على محتوى الصفحة
                        page_source = await page.content()
                        logger.info(
                            f"📄 تم الحصول على محتوى الصفحة ({len(page_source)} حرف)"
                        )

                        # التحقق من هيكل الصفحة وتحليلها
                        self._verify_page_structure(page_source)
                        # شكل الصفحة بيتسجل قبل التحليل: صفر صفوف مش دليل عطل،
                        # والحكم على الشكل هو اللي بيفرق بين «لسه مانزلتش» و«اتغيرت».
                        page_soup = _build_soup(page_source)
                        self.last_page_state, self.last_page_reason = (
                            classify_results_page(page_source, soup=page_soup)
                        )
                        result = self._parse_cbe_html(page_source, soup=page_soup)

                        if result is None or result.empty:
                            logger.warning("⚠️ تم الحصول على بيانات فارغة من الصفحة")
                        else:
                            logger.info(f"✅ تم استخراج {len(result)} سجل بنجاح")

                        return result

                    except Exception as e:
                        logger.error(f"❌ فشل استخراج البيانات: {e}", exc_info=True)

                        # معالجة خاصة لأخطاء Playwright
                        error_str = str(e).lower()
                        if (
                            "executable doesn't exist" in error_str
                            or "browser executable" in error_str
                        ):
                            error_msg = (
                                "❌ Playwright browsers not installed. Please run:\n"
                                "playwright install chromium"
                            )
                            logger.error(error_msg)
                            raise RuntimeError(error_msg) from e

                        if "timeout" in error_str:
                            logger.error(
                                "❌ انتهت مهلة التحميل - تحقق من الاتصال بالإنترنت"
                            )

                        # محاولة التقاط لقطة شاشة للتشخيص
                        if page:
                            try:
                                debug_dir = "debug"
                                os.makedirs(debug_dir, exist_ok=True)
                                screenshot_path = os.path.join(
                                    debug_dir,
                                    f"error_{int(asyncio.get_event_loop().time())}.png",
                                )
                                await page.screenshot(
                                    path=screenshot_path, full_page=True
                                )
                                logger.warning(
                                    f"📸 تم حفظ لقطة شاشة للخطأ في {screenshot_path}"
                                )
                            except Exception as ss_err:
                                logger.debug(f"⚠️ فشل التقاط لقطة شاشة: {ss_err}")

                        raise  # إعادة إثارة الاستثناء للتعامل معه في backoff_retry

        finally:
            # تنظيف الموارد
            try:
                if page:
                    await page.close()
                if context:
                    await context.close()
                if browser:
                    await browser.close()
            except Exception as cleanup_err:
                logger.debug(f"⚠️ خطأ في تنظيف الموارد: {cleanup_err}")

    def _validate_cached_dates(self, df: pd.DataFrame) -> Optional[pd.DataFrame]:
        """
        التحقق من صحة التواريخ في البيانات المخزنة مؤقتاً وإزالة السجلات غير الصالحة.
        """
        try:
            date_col = getattr(C, "DATE_COLUMN_NAME", "scrape_date")

            if date_col not in df.columns:
                logger.warning(
                    f"⚠️ عمود التاريخ '{date_col}' غير موجود في البيانات المخزنة مؤقتاً"
                )
                logger.info(f"الأعمدة الموجودة: {list(df.columns)}")
                return None

            # تحويل التواريخ إلى datetime للفحص
            date_series = pd.to_datetime(df[date_col], errors="coerce")

            # التحقق من وجود تواريخ غير صالحة (1970-01-01 أو NaT)
            invalid_dates = (date_series.dt.year == 1970) | date_series.isna()

            if invalid_dates.any():
                invalid_count = invalid_dates.sum()
                total_count = len(df)
                logger.warning(
                    f"⚠️ تم العثور على {invalid_count} سجل بتاريخ غير صالح من أصل {total_count} في التخزين المؤقت"
                )

                # إزالة السجلات ذات التواريخ غير الصالحة
                valid_data = df[~invalid_dates].copy()

                if valid_data.empty:
                    logger.error(
                        "❌ لا توجد بيانات صالحة في التخزين المؤقت بعد إزالة التواريخ غير الصالحة"
                    )
                    return None

                logger.info(
                    f"✅ تم الاحتفاظ بـ {len(valid_data)} سجل صالح من التخزين المؤقت"
                )
                return valid_data
            else:
                logger.info(f"✅ جميع التواريخ في التخزين المؤقت صالحة ({len(df)} سجل)")
                return df

        except Exception as e:
            logger.error(f"❌ خطأ في التحقق من صحة التواريخ في التخزين المؤقت: {e}")
            return None

    async def get_latest_yields_async(
        self, force_refresh: bool = False
    ) -> Optional[pd.DataFrame]:
        """
        جلب بيانات أذون الخزانة، مع استخدام التخزين المؤقت لتجنب الطلبات المتكررة.
        """
        cache_key = "df_latest"

        if not force_refresh and self.cache:
            try:
                cached_data = self.cache.get(cache_key)
                if cached_data is not None and not cached_data.empty:
                    logger.info("✅ تم العثور على البيانات في التخزين المؤقت.")

                    # التحقق من صحة التواريخ في البيانات المخزنة مؤقتاً
                    validated_data = self._validate_cached_dates(cached_data)
                    if validated_data is not None and not validated_data.empty:
                        logger.info(
                            f"✅ تم التحقق من صحة {len(validated_data)} سجل من التخزين المؤقت"
                        )
                        return validated_data
                    else:
                        logger.warning(
                            "⚠️ البيانات المخزنة مؤقتاً تحتوي على تواريخ غير صالحة، سيتم إعادة الاستخراج"
                        )
                        # إذا كانت البيانات المخزنة مؤقتاً غير صالحة، احذفها من التخزين المؤقت
                        try:
                            self.cache.invalidate(cache_key)
                            logger.info(
                                "🗑️ تم حذف البيانات غير الصالحة من التخزين المؤقت"
                            )
                        except Exception as e:
                            logger.warning(
                                f"⚠️ خطأ في حذف البيانات غير الصالحة من التخزين المؤقت: {e}"
                            )
            except Exception as e:
                logger.warning(f"⚠️ خطأ في قراءة التخزين المؤقت: {e}")

        if force_refresh:
            logger.info("🔄 تم تفعيل خيار التحديث القسري، يتم تجاوز التخزين المؤقت.")

        live_data = await self._scrape_from_web_async()

        if live_data is not None and not live_data.empty and self.cache:
            try:
                self.cache.set(cache_key, live_data)
                logger.info("💾 تم تخزين البيانات الجديدة في التخزين المؤقت.")
            except Exception as e:
                logger.warning(f"⚠️ خطأ في كتابة التخزين المؤقت: {e}")

        return live_data

    def get_latest_yields(self) -> Optional[pd.DataFrame]:
        """نسخة متزامنة من get_latest_yields_async"""
        try:
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                return asyncio.run(self.get_latest_yields_async())
            # فيه loop شغال في الخيط ده (ممكن يحصل على Windows): asyncio.run هيرفض،
            # فبنشغّل الجلب في خيط تاني بـ loop خاص بيه ونستنى النتيجة.
            from concurrent.futures import ThreadPoolExecutor

            with ThreadPoolExecutor(max_workers=1) as pool:
                return pool.submit(
                    lambda: asyncio.run(self.get_latest_yields_async())
                ).result()
        except Exception as e:
            logger.error(f"❌ خطأ في get_latest_yields: {e}")
            return None


# =============================================================================
# فحص معقولية البيانات المسحوبة قبل الحفظ
# =============================================================================
# لو البنك المركزي غيّر شكل الصفحة، السكرابر ممكن يقرأ أعمدة غلط (مبالغ بدل عوائد)
# ويحفظها، فتدخل في الحاسبات وتطلع تنبيهات كاذبة. القيم دي حدود واسعة متستبعدش
# أي سوق طبيعي، هدفها صيد الأعمدة المتلخبطة مش الأرقام الحقيقية.
MIN_PLAUSIBLE_YIELD = 0.0  # العائد لازم يكون موجب
MAX_PLAUSIBLE_YIELD = 60.0  # أعلى من أي عائد تاريخي متوقع بهامش كبير
MIN_PLAUSIBLE_TENOR_DAYS = 7
MAX_PLAUSIBLE_TENOR_DAYS = 800
MAX_FUTURE_SESSION_DAYS = 1  # تاريخ الجلسة مش ممكن يكون في المستقبل
MAX_YIELD_JUMP_POINTS = 7.0  # قفزة أكبر من كده عن آخر جلسة لنفس الأجل = تحذير


def validate_scraped_data(
    df: pd.DataFrame,
    previous_data: Optional[pd.DataFrame] = None,
) -> pd.DataFrame:
    """
    يتحقق من معقولية البيانات المسحوبة قبل حفظها.

    يرفع ValueError (فلا يُحفظ شيء) لو فيه قيم مستحيلة: أعمدة ناقصة، أرقام غير
    رقمية، عائد خارج (0, 60]، أجل خارج [7, 800] يوم، أو تاريخ جلسة غير مقروء أو
    في المستقبل. أما الشذوذ الممكن (قفزة كبيرة عن آخر جلسة) فيُسجَّل كتحذير فقط
    وتُقبل البيانات، لأنه ممكن يكون حركة سوق حقيقية.
    """
    from datetime import timedelta

    if df is None or df.empty:
        raise ValueError("البيانات المسحوبة فارغة - يُمنع الحفظ")

    tenor_col = getattr(C, "TENOR_COLUMN_NAME", "tenor")
    yield_col = getattr(C, "YIELD_COLUMN_NAME", "yield")
    session_col = getattr(C, "SESSION_DATE_COLUMN_NAME", "session_date")

    missing = [c for c in (tenor_col, yield_col, session_col) if c not in df.columns]
    if missing:
        raise ValueError(f"أعمدة أساسية ناقصة في البيانات المسحوبة: {missing}")

    out = df.copy()
    out[tenor_col] = pd.to_numeric(out[tenor_col], errors="coerce")
    out[yield_col] = pd.to_numeric(out[yield_col], errors="coerce")
    if out[[tenor_col, yield_col]].isna().any().any():
        bad = out[out[[tenor_col, yield_col]].isna().any(axis=1)]
        raise ValueError(
            f"قيم غير رقمية في الأجل أو العائد ({len(bad)} صف) - احتمال تغيّر شكل صفحة البنك المركزي"
        )

    bad_yield = out[
        (out[yield_col] <= MIN_PLAUSIBLE_YIELD) | (out[yield_col] > MAX_PLAUSIBLE_YIELD)
    ]
    if not bad_yield.empty:
        raise ValueError(
            f"عائد خارج النطاق المعقول ({MIN_PLAUSIBLE_YIELD}, {MAX_PLAUSIBLE_YIELD}]: "
            f"{bad_yield[yield_col].tolist()} - احتمال قُرئ عمود غلط من الصفحة"
        )

    bad_tenor = out[
        (out[tenor_col] < MIN_PLAUSIBLE_TENOR_DAYS)
        | (out[tenor_col] > MAX_PLAUSIBLE_TENOR_DAYS)
    ]
    if not bad_tenor.empty:
        raise ValueError(
            f"أجل خارج النطاق المعقول [{MIN_PLAUSIBLE_TENOR_DAYS}, {MAX_PLAUSIBLE_TENOR_DAYS}] يوم: "
            f"{bad_tenor[tenor_col].tolist()}"
        )

    # تنسيق صريح (يوم/شهر/سنة) بدل ما pandas تستنتج التنسيق بنفسها: الاستنتاج بيقبل
    # يقرا 05/11 على إنه 11 مايو لو أول قيمة في العمود كانت بتنسيق شهر/يوم، والغلط
    # بيعدّي في صمت. نفس التنسيق اللي السكرابر بيقرا بيه الصفحة فوق.
    session_dt = pd.to_datetime(out[session_col], format="%d/%m/%Y", errors="coerce")
    if session_dt.isna().any():
        raise ValueError(
            f"تواريخ جلسة غير مقروءة: {out.loc[session_dt.isna(), session_col].tolist()}"
        )
    future_limit = pd.Timestamp(cairo_now() + timedelta(days=MAX_FUTURE_SESSION_DAYS))
    if (session_dt > future_limit).any():
        raise ValueError(
            f"تاريخ جلسة في المستقبل: {out.loc[session_dt > future_limit, session_col].tolist()}"
        )

    # فحص تحذيري فقط: قفزة كبيرة عن آخر جلسة محفوظة لنفس الأجل
    if previous_data is not None and not previous_data.empty:
        try:
            prev = previous_data.copy()
            prev[yield_col] = pd.to_numeric(prev[yield_col], errors="coerce")
            prev[tenor_col] = pd.to_numeric(prev[tenor_col], errors="coerce")
            prev = prev.dropna(subset=[yield_col, tenor_col])
            prev_map = prev.groupby(prev[tenor_col].astype(int))[yield_col].last()
            for _, row in out.iterrows():
                old = prev_map.get(int(row[tenor_col]))
                if (
                    old is not None
                    and abs(float(row[yield_col]) - float(old)) > MAX_YIELD_JUMP_POINTS
                ):
                    logger.warning(
                        f"⚠️ قفزة كبيرة في عائد أجل {int(row[tenor_col])}: "
                        f"من {old} إلى {row[yield_col]} - تُقبل البيانات لكن يُرجى المراجعة"
                    )
        except Exception as e:
            logger.warning(f"تعذر فحص قفزات العائد مقارنة بالجلسة السابقة: {e}")

    logger.info(f"✅ اجتازت البيانات فحص المعقولية ({len(out)} صف)")
    return out


def _load_previous_yields(data_store) -> Optional[pd.DataFrame]:
    """أحدث بيانات محفوظة للمقارنة التحذيرية، أو None عند التعذر."""
    try:
        latest = data_store.load_latest_data()
        prev_df = latest[0] if isinstance(latest, tuple) else latest
        if prev_df is not None and not prev_df.empty:
            return prev_df
    except Exception as e:
        logger.warning(f"تعذر تحميل البيانات السابقة للمقارنة: {e}")
    return None


async def fetch_and_update_data_async(
    data_source: CbeScraper,
    data_store: HistoricalDataStore,
    status_callback: Optional[Callable[[str], None]] = None,
    force_refresh: bool = False,
) -> Optional[bool]:
    """
    جلب البيانات وتحديث قاعدة البيانات مع مقارنة دقيقة لتجنب التحديثات غير الضرورية.
    """
    try:
        if status_callback:
            status_callback("جاري جلب البيانات...")

        # الخطوة 1: جلب البيانات من الموقع، مع تجاهل الكاش إذا طُلب ذلك
        latest_data = await data_source.get_latest_yields_async(
            force_refresh=force_refresh
        )

        if latest_data is None or latest_data.empty:
            state = getattr(data_source, "last_page_state", "") or SCRAPE_NOT_PUBLISHED
            reason = getattr(data_source, "last_page_reason", "")
            if status_callback:
                status_callback(
                    "شكل صفحة النتائج اتغير"
                    if state == SCRAPE_LAYOUT_CHANGED
                    else "لا توجد نتائج جديدة على الموقع بعد"
                )
            # الحالة بترجع للفوق عشان تتفرق: لسه مانزلتش (تسكت) مقابل اتغيرت (تنبه مرة)
            return {"state": state, "reason": reason}

        # الخطوة 1.5: فحص المعقولية قبل أي حفظ — لو القيم مستحيلة يُرفع ValueError
        # فلا يُحفظ شيء ويتعامل معه update_data كفشل (تنبيه + عداد الفشل المستمر)
        latest_data = validate_scraped_data(
            latest_data, previous_data=_load_previous_yields(data_store)
        )

        if status_callback:
            status_callback("تم الجلب، جاري التحقق من التكرار...")

        # التحقق دائمًا مما إذا كانت البيانات مكررة قبل أي حفظ
        is_duplicate, reason = data_store.is_duplicate_data(latest_data)
        if is_duplicate:
            if status_callback:
                status_callback(f"✅ البيانات مكررة - لا حاجة للحفظ: {reason}")
            logger.info(f"✅ تم اكتشاف البيانات المكررة: {reason}")
            return False

        # الآن نقوم بالحفظ لأن البيانات جديدة وغير مكررة
        try:
            if status_callback:
                status_callback("جاري حفظ البيانات الجديدة...")
            data_store.save_data(latest_data)

            if status_callback:
                status_callback("✅ تم حفظ البيانات الجديدة بنجاح!")

            logger.info("✅ تم حفظ البيانات الجديدة في قاعدة البيانات")
            return True

        except PartialScrapeError:
            # الحارس بتاع السحب الناقص بعت تنبيهه خلاص. بنطلع الاستثناء زي ما هو عشان
            # update_data يتعامل معاه في مساره المخصص: تنبيه واحد بدل partial_scrape
            # وupdate_failed لنفس العطل (مراجعة 2026-12-09).
            raise
        except Exception as e:
            logger.error(f"❌ خطأ في حفظ البيانات: {e}")
            if status_callback:
                status_callback(f"فشل حفظ البيانات: {str(e)}")
            return None

    except PartialScrapeError:
        # نفس السبب: ممنوع الـ except العام تحت يبلعه ويحوّله لـ None.
        raise
    except Exception as e:
        logger.error(f"❌ خطأ عام في fetch_and_update_data_async: {e}", exc_info=True)
        if status_callback:
            status_callback(f"خطأ في العملية: {str(e)}")
        return None
