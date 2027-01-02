"""
Constants for the Treasury Bills Calculator application.
الثوابت المستخدمة في تطبيق حاسبة أذون الخزانة.

This file consolidates all magic strings, column names, URLs, and default values
to improve maintainability and prevent errors.
"""

import os

# =============================================================================
# COLUMN NAMES - أسماء الأعمدة
# =============================================================================
TENOR_COLUMN_NAME = "tenor"
YIELD_COLUMN_NAME = "yield"
DATE_COLUMN_NAME = "scrape_date"
SESSION_DATE_COLUMN_NAME = "session_date"

# =============================================================================
# DATABASE - قاعدة البيانات
# =============================================================================
DB_FILENAME = "cbe_historical_data.db"
TABLE_NAME = "cbe_t_bills"

# =============================================================================
# WEB SCRAPING - استخراج البيانات من الويب
# =============================================================================
CBE_DATA_URL = "https://www.cbe.org.eg/ar/auctions/egp-t-bills"
YIELD_ANCHOR_TEXT = "متوسط العائد المرجح"
ACCEPTED_BIDS_KEYWORD = "المقبولة"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

# Web scraping controls
SCRAPER_TIMEOUT_SECONDS = 60

# =============================================================================
# FINANCIAL - المالية
# =============================================================================
DAYS_IN_YEAR = 365.0
DEFAULT_TAX_RATE_PERCENT = 20.0
MIN_T_BILL_AMOUNT = 25000.0
T_BILL_AMOUNT_STEP = 25000.0
# أعلى قيمة اسمية مسموحة في الحاسبة (كانت مقتصرة على أقصى حقل الأرقام،
# ولازم تتحقق في السيرفر كمان بعد ما الحقل بقى نصّي).
MAX_T_BILL_AMOUNT = 1000000000.0
# ^ سقف أمان فقط، مش سقف حقيقي: قراره 2026-12-22 إن مفيش حد أعلى مصطنع،
# والقاعدة هي موجب ومن مضاعفات 25,000 (MIN_T_BILL_AMOUNT وT_BILL_AMOUNT_STEP).
# كان 10,000,000 فكان بيمنع حساب 100 مليون، وهو نفس السقف اللي كان في الـAPI (row 22).

# =============================================================================
# TENORS - الآجال المتاحة
# =============================================================================
# الآجال الأساسية. أذن السنة بيظهر أحيانًا 357 أو 336 بدل 364 (حسب تاريخ الإصدار)،
# وبيتوحد تلقائيًا في tenors.py. الآجال الجديدة بتظهر تلقائيًا من البيانات.
TENORS = [91, 182, 273, 364]

# =============================================================================
# LOCALIZATION - التوطين
# =============================================================================
TIMEZONE = "Africa/Cairo"

# =============================================================================
# UI CONSTANTS - ثوابت واجهة المستخدم
# =============================================================================
APP_TITLE = "حاسبة أذون الخزانة المصرية"
APP_HEADER = "تطبيق تفاعلي لحساب وتحليل عوائد أذون الخزانة المصرية"
AUTHOR_NAME = "Mohamed AL-QaTri"

# =============================================================================
# ESSENTIAL TEXT MARKERS - علامات النصوص الأساسية
# =============================================================================
# List of essential texts that must be present on the page to ensure code functionality
ESSENTIAL_TEXT_MARKERS = [
    "النتائج",
    "تاريخ الجلسة",
    YIELD_ANCHOR_TEXT,  # "متوسط العائد المرجح"
    ACCEPTED_BIDS_KEYWORD,  # "المقبولة"
]

# =============================================================================
# LEDGER - دفتر المحفظة (رسوم تقديرية، ملاحظة في صفحة المساعدة)
# القيم دي تقدير لحد ما تتأكد من كشف الحساب، ومش أرقام رسمية مؤكدة.
# =============================================================================
LEDGER_TABLE_NAME = "tbill_purchases"
LEDGER_REDEMPTION_FEE_RATE = 0.001  # 1 في الألف
LEDGER_REDEMPTION_FEE_CAP = 1000.0
LEDGER_CUSTODY_ANNUAL_RATE = 0.0002  # 0.02% سنويًا

# عمولة البيع في السوق الثانوي، من جدول العمولات المنشور: ٠٫٠٥٪ من القيمة
# الاسمية، بحد أدنى ٥٠ جنيهًا وحد أقصى ١٠٠٠ جنيه. مفيش رسم استحقاق على البيع:
# الرسم ده بيتخصم وقت صرف القيمة الاسمية، واللي بيستلمها في البيع هو المشتري.
# «بيع/شراء أذون خزانة: ٢٫٥ في المية ألف عند التنفيذ، بحد أقصى ١٠٠٠ جنيه» —
# سطر واحد في جدول البنك الأهلي للشراء والبيع، ومفيش حد أدنى.
SALE_FEE_RATE = 0.000025  # 2.5 لكل 100 ألف (٠.٠٠٢٥٪)، بحد أقصى ١٠٠٠
SALE_FEE_MIN = 0.0
SALE_FEE_MAX = 1000.0
CUSTODY_ANNUAL_RATE = 0.0002
LEDGER_SESSION_TIMEOUT_SECONDS = 900
LEDGER_DB_CONNECT_TIMEOUT = 5
LEDGER_DB_POOL_TIMEOUT = 8
LEDGER_DB_STATEMENT_TIMEOUT_MS = 8000
LEDGER_TIMELINE_MAX_OPEN = 80
LEDGER_TIMELINE_MAX_CLOSED = 20
LEDGER_TABLE_MAX_ROWS = 300
LEDGER_NOTE_MAX_CHARS = 500  # حد الملاحظة في الإدخال الجديد بس (القديم ما بيتقصش)
LEDGER_MAX_ROWS = 20000  # سقف أمان لعدد الأذون في المحفظة (إضافة جديدة بس)
LEDGER_PURCHASE_FEE_RATE = 0.000025  # 2.5 لكل 100 ألف (٠.٠٠٢٥٪)، بحد أقصى ١٠٠٠
LEDGER_PURCHASE_FEE_CAP = 1000.0
LEDGER_NEAR_MATURITY_DAYS = 14  # أقل من كده الأذن يتلوّن "قرب يستحق" في الخط الزمني


# =============================================================================
# ALERTS - قراءة ALERTS_ENABLED في مكان واحد
# =============================================================================
def alerts_enabled(env=None) -> bool:
    """هل تنبيهات تليجرام مفعّلة؟

    القاعدة: المتغير مش موجود = مفعّل (الافتراضي)، وقيمة فاضية = معطّل.
    السبب: الـ workflow بيمرّر `${{ secrets.ALERTS_ENABLED }}`، ولو السر مش موجود
    جيت هب بيحط نص فاضي. القيمة الفاضية كانت بتتقري "true" في telegram_health
    و"false" في update_data وalert_retry، فالتشغيلة كانت تقول "التنبيهات شغالة"
    وهي مش بتبعت حاجة (مراجعة 2026-12-09). scripts/telegram_health.py فيه نسخة
    مطابقة، لأن الـ gate job بيسحب scripts/ لوحدها من غير باقي الريبو.
    """
    source = os.environ if env is None else env
    raw = source.get("ALERTS_ENABLED")
    if raw is None:
        return True
    return str(raw).strip().lower() == "true"
