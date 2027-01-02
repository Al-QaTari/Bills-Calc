"""
دفتر محفظة أذون الخزانة (الحسابات + التخزين).

قواعد الخصوصية:
- التخزين في PostgreSQL فقط (POSTGRES_URI). مفيش بديل محلي: لو القاعدة مش متاحة،
  الدفتر يتقفل ويظهر خطأ، ومفيش بيانات بتتكتب في ملف.
- كل قراءة وكتابة تعدي على LedgerStore، والواجهة بتتأكد من كلمة المرور قبل ما تنده عليه.

قواعد الأرقام:
- التواريخ الرسمية (الإصدار والاستحقاق) منفصلة عن تواريخ كشف الحساب الفعلية.
- الربح المتوقع (تقدير) منفصل عن الربح المحقق (من أرقام كشف الحساب).
- الرسوم غير المعروفة قيمتها None (مش صفر) وبتتعلم "غير مؤكدة".
"""

import json
import logging
import math
import os
import weakref
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Dict, List, Optional

from sqlalchemy import (
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    Integer,
    MetaData,
    String,
    Table,
    func,
    insert,
    select,
    text,
    update,
)

import constants as C
import db_access

logger = logging.getLogger(__name__)


def _generation_schema_missing(error) -> bool:
    """True لو الخطأ معناه إن 049 لسه ما اتنفذتش (جدول أو دالة مش موجودين).

    42P01 = الجدول مش موجود، 42883 = الدالة مش موجودة. أي كود تاني (42501
    صلاحية مرفوضة مثلًا) مش تخطي: الكتابة بترجع معاه.
    """
    code = getattr(error, "pgcode", None) or getattr(error, "sqlstate", None)
    if code is None:
        orig = getattr(error, "orig", None)
        code = getattr(orig, "pgcode", None) or getattr(orig, "sqlstate", None)
    return code in ("42P01", "42883")


# ---------------------------------------------------------------------------
# تنسيق نصوص محلي (بدون utils)
# الملف ده بيتشغّل كمان في workflow خفيف (ledger_alerts.yml) بـ sparse checkout
# ومن غير pandas ولا streamlit، فأي استيراد من utils بيكسر التشغيلة قبل ما توصل
# لقاعدة البيانات أصلًا. الدوال دي نفس مخرجات utils.counted/format_date بالظبط،
# و test_ledger_alerts_workflow_env بيتأكد إن النص واحد.
# ---------------------------------------------------------------------------
def _counted_days(number: int) -> str:
    """«يوم واحد»، «يومان»، «٣ أيام»، «١١ يومًا» — نفس صيغة utils.counted(number, "day").

    الصيغ: ١ «يوم واحد»، ٢ «يومان»، ٣-١٠ «أيام»، ١١-٩٩ «يومًا»، ١٠٠ و١٠١ «يوم»،
    ١٠٢ «يومان»، ١٠٣ «أيام»، ١١١ «يومًا».

    الباقي (n % 100) هو اللي بيحدد الصيغة، مش الرقم كله: ١٠٣ = مئة وثلاثة، والمعدود
    بيتبع الجزء الأخير، فـ«١٠٣ أيام» هي الصح. من غير الـmodulo كانت بتطلع
    «١٠٣ يومًا»، ومن غير تصحيح تاني بقت «١٠٣ أيام» تطلع «يومًا» برضه - الاتنين غلط.
    """
    n = abs(int(number))
    if n == 0:
        return "0"
    if n == 1:
        return "يوم واحد"
    if n == 2:
        return "يومان"
    rest = n % 100
    if rest in (0, 1):
        word = "يوم"
    elif rest == 2:
        word = "يومان"
    elif 3 <= rest <= 10:
        word = "أيام"
    else:
        word = "يومًا"
    return f"{n:,} {word}"


def _format_date(value) -> str:
    """تاريخ بصيغة يوم/شهر/سنة — نفس صيغة utils.format_date."""
    if value is None:
        return ""
    try:
        return f"{value:%d/%m/%Y}"
    except (TypeError, ValueError):
        return str(value)


class LedgerUnavailable(RuntimeError):
    """الدفتر مقفول: القاعدة مش متاحة أو الإعدادات ناقصة."""


class LedgerReadOnly(LedgerUnavailable):
    """وضع القراءة فقط: القراءة شغالة، والكتابة بتترفض برسالة مفهومة."""


# ---------------------------------------------------------------------------
# الحسابات
# ---------------------------------------------------------------------------
def round2(value: float) -> float:
    """التقريب بنفس قاعدة الواجهة (money.ts: round2).

    النصف بعيدًا عن الصفر، والإزاحة بتحصل على الأرقام العشرية من نصها لا من تمثيلها
    الثنائي. `round()` في بايثون بتقرّب للنصف الزوجي وبتشتغل على التمثيل الثنائي،
    فـround(2.675, 2) بتطلع 2.67 بينما نفس الرقم في الواجهة بيطلع 2.68: قرش واحد يفرق
    بين رقم الحاسبة ورقم الخادم والمخزّن.
    """
    if not math.isfinite(value):
        return value
    shifted = (Decimal(repr(abs(value))) * 100).quantize(
        Decimal(1), rounding=ROUND_HALF_UP
    )
    rounded = int(shifted) / 100
    return rounded if value >= 0 else -rounded


def estimate_redemption_fee(face_value: float) -> float:
    """رسم الاستحقاق التقديري: 1 في الألف بحد أقصى 1000 جنيه."""
    return round2(
        min(face_value * C.LEDGER_REDEMPTION_FEE_RATE, C.LEDGER_REDEMPTION_FEE_CAP)
    )


def estimate_purchase_fee(face_value: float) -> float:
    """رسم الشراء التقديري: 2.5 لكل 100 ألف (0.0025%) بحد أقصى 1000 جنيه (جدول رسوم أمين الحفظ)."""
    return round2(
        min(face_value * C.LEDGER_PURCHASE_FEE_RATE, C.LEDGER_PURCHASE_FEE_CAP)
    )


def estimate_custody_fee(face_value: float, days: int) -> float:
    """رسم الحفظ التقديري: 0.02% سنويًا موزعة على أيام الاحتفاظ."""
    return round2(face_value * C.LEDGER_CUSTODY_ANNUAL_RATE * days / C.DAYS_IN_YEAR)


def maturity_from_issue(issue_date: date, days: int) -> date:
    """الاستحقاق = تاريخ الإصدار + عدد أيام الأجل."""
    return issue_date + timedelta(days=int(days))


def known_fees_total(row: Dict[str, Any]) -> float:
    return sum(
        float(row[k] or 0)
        for k in ("purchase_fee", "redemption_fee", "custody_fee")
        if row.get(k) is not None
    )


# القيم اللي بتتأكد من الكشف كل واحدة لوحدها: مفتاح -> (عمود التخزين، الاسم)
class RowNotFound(RuntimeError):
    """تعديل صف مش موجود: الاستدعاء كان بيرجع بنجاح من غير ما يلمس حاجة."""


class VersionConflict(RuntimeError):
    """الصف اتعدّل بعد ما القيمة اللي على الشاشة اتقرأت.

    الموقع كان بيعدّل فوق تعديل أحدث في صمت: النسخة بتزيد في القاعدة، والقيمة
    القديمة اللي على الشاشة بتكتب فوق الجديدة. الـAPI بيرفض ده من الأول
    (handlers/ledger.ts: شرط على version)، والموقع بقى بيعمل زيه.
    """


CONFIRM_FIELDS = {
    "purchase_debit_date": ("actual_purchase_debit_date", "تاريخ خصم الشراء"),
    "purchase_debit": ("actual_purchase_debit", "المبلغ المخصوم عند الشراء"),
    "credit_date": ("actual_credit_date", "تاريخ نزول القيمة الاسمية"),
    "proceeds": ("actual_proceeds", "المبلغ المستلم"),
    "tax": ("actual_tax_debit", "الضريبة المخصومة"),
    "fees": ("actual_fees", "إجمالي الرسوم المخصومة"),
}
# الربح المحقق مايتحسبش إلا لما كل دول يتأكدوا (تاريخ خصم الشراء معلومة بس)
REQUIRED_FOR_PROFIT = ("purchase_debit", "credit_date", "proceeds", "tax", "fees")


def confirmed_fields(row: Dict[str, Any]) -> set:
    """
    القيم المؤكدة من الكشف. صف قديم (من غير العمود) كل قيمة فيه متسجلة كانت متأكدة،
    والمبلغ المستلم فيه هو القيمة الاسمية افتراضيًا.
    """
    raw = row.get("confirmed_fields")
    if raw is None:
        got = {k for k, (col, _) in CONFIRM_FIELDS.items() if row.get(col) is not None}
        got.add("proceeds")
        return got
    return {
        k
        for k in str(raw).split(",")
        if k in CONFIRM_FIELDS and (row.get(CONFIRM_FIELDS[k][0]) is not None)
    }


def confirm_field_update(row: Dict[str, Any], key: str, value: Any) -> Dict[str, Any]:
    """التحديث اللي بيتكتب لما قيمة واحدة تتأكد: القيمة نفسها + إضافتها للمؤكدين."""
    col = CONFIRM_FIELDS[key][0]
    cf = confirmed_fields(row) | {key}
    out = {col: value, "confirmed_fields": ",".join(sorted(cf))}
    if key == "fees":
        out["fees_confirmed"] = True
    # نسخة الصف اللي على الشاشة: update_row بتحوّلها لشرط، فالتأكيد بيرفض لو
    # حد عدّل الصف في الوقت اللي بين القراءة والضغط.
    if row.get("version") is not None:
        out["version"] = row["version"]
    return out


def field_status(row: Dict[str, Any], key: str, current: Any) -> str:
    """confirmed | changed (القيمة المكتوبة غير المؤكدة المحفوظة) | estimate."""
    if key not in confirmed_fields(row):
        return "estimate"
    saved = row.get(CONFIRM_FIELDS[key][0])
    # مفيش قيمتين نقارنهم: صف قديم متأكد من غير رقم محفوظ (زي "proceeds" في صف من
    # غير عمود confirmed_fields وعموده NULL)، أو الحقل فاضي دلوقتي. منعتبره "اتغير"
    # بدل ما نرمي TypeError من float(None).
    if saved is None or current is None:
        return "changed"
    if isinstance(saved, float) or isinstance(current, float):
        same = abs(float(saved) - float(current)) < 0.005
    else:
        same = saved == current
    return "confirmed" if same else "changed"


def all_confirmed(row: Dict[str, Any]) -> bool:
    return set(REQUIRED_FOR_PROFIT) <= confirmed_fields(row)


def fees_complete(row: Dict[str, Any]) -> bool:
    """كل الرسوم معروفة ومأكدة من الكشف؟"""
    return (
        "fees" in confirmed_fields(row)
        if row.get("confirmed_fields") is not None
        else bool(row.get("fees_confirmed"))
    )


# أكبر فرق مسموح بين الاستحقاق وبين الإصدار + الأجل.
#
# الاستحقاق مش دايمًا الإصدار + الأجل: الأجل 336 و357 بيتعرضوا كـ364 (والعكس)،
# فالفرق بيوصل 28 يوم. والفرق الحقيقي اللي المُراجع لقاه (إذن 364 يوم باستحقاق
# 30 يوم) بيوصل 334. الحد 31 يوم بعيد عن الاتنين: بيسمح بالطيء وبيرفض التناقض.
MATURITY_TOLERANCE_DAYS = 31


def maturity_problem(
    issue_date: date, tenor_days: int, maturity_date: date
) -> Optional[str]:
    """الاستحقاق لازم يكون الإصدار + الأجل، في حدود الطيء المعروف.

    الرسالة بتقول المتوقع وإيه اللي غلط، مش «تاريخ غير صالح».
    """
    issue = issue_date.date() if isinstance(issue_date, datetime) else issue_date
    maturity = (
        maturity_date.date() if isinstance(maturity_date, datetime) else maturity_date
    )
    expected = issue + timedelta(days=int(tenor_days))
    difference = abs((maturity - expected).days)
    if difference <= MATURITY_TOLERANCE_DAYS:
        return None
    return (
        "الاستحقاق لازم يكون تاريخ الإصدار + الأجل: "
        f"المتوقع {expected.strftime('%d/%m/%Y')} والأجل {int(tenor_days)} يومًا، "
        f"والمسجّل {maturity.strftime('%d/%m/%Y')} بفارق {difference} يومًا."
    )


def sale_date_problem(sold_on: date, row: Dict[str, Any]) -> Optional[str]:
    """تاريخ البيع لازم يقع بين الإصدار والاستحقاق.

    البيع قبل الإصدار أو بعد الاستحقاق مش بيع في السوق الثانوي: الأول مش موجود
    والتاني استحقاق. الرسالة عربية ومحددة، والواجهة بتقفل زرار الحفظ بيها،
    والـAPI بيرفضها كمان (handlers/ledger.ts).
    """
    issue = row["issue_date"]
    maturity = row["maturity_date"]
    if isinstance(issue, datetime):
        issue = issue.date()
    if isinstance(maturity, datetime):
        maturity = maturity.date()
    day = sold_on.date() if isinstance(sold_on, datetime) else sold_on
    if day < issue:
        return "تاريخ البيع قبل تاريخ الإصدار. راجع التاريخ."
    if day > maturity:
        return "تاريخ البيع بعد تاريخ الاستحقاق. راجع التاريخ."
    return None


def is_sold(row: Dict[str, Any]) -> bool:
    return row.get("sold_on") is not None


def expected_net(row: Dict[str, Any]) -> float:
    """
    الربح الصافي المتوقع (تقدير).
    للأذن المحتفظ بيه للاستحقاق: العائد الإجمالي - الضريبة - الرسوم المعروفة.
    للأذن المباع في السوق الثانوي: صافي البيع (بعد الضريبة) - تمن الشراء - رسم
    الشراء والحفظ وعمولة البيع (رسم الاستحقاق مش بينطبق).

    تمن الشراء لازم يتخصم: `sale_net` هو الكاش اللي دخل من البيع بعد الضريبة، مش
    ربح. من غيره الرقم المعروض بيبقى الكاش كله (495,400 في مثال 500,000 اسمية
    اتباعت بـ500,000) بدل الربح الحقيقي (18,400).

    عمولة البيع (053) بتتخصم كمان، مرة واحدة. قبلها كانت بتضيع: البيع بيسجل السعر
    والضريبة والصافي، ومحدش كان بيسجل العمولة اللي الحاسبة حسبتها، فرقم الدفتر كان
    أعلى من رقم حاسبة السوق الثانوي بنفس العمولة. نفس القاعدة في
    `api/src/money.ts` (saleProfit).
    """
    if is_sold(row) and row.get("sale_net") is not None:
        fees = sum(
            float(row[k] or 0)
            for k in ("purchase_fee", "custody_fee", "sale_fee")
            if row.get(k) is not None
        )
        return float(row["sale_net"]) - float(row.get("purchase_price") or 0) - fees
    return float(row["gross_return"]) - float(row["tax_amount"]) - known_fees_total(row)


def proceeds(row: Dict[str, Any]) -> float:
    """المبلغ المستلم فعلاً: اللي في الكشف لو متسجل، وإلا القيمة الاسمية."""
    v = row.get("actual_proceeds")
    return float(v) if v is not None else float(row["face_value"])


def expected_timeline(row: Dict[str, Any]) -> List[Dict[str, Any]]:
    """
    الحركات المتوقعة على الحساب (تقدير تلقائي، والتواريخ الفعلية من الكشف):
    خصم سعر الشراء عند الإصدار، نزول القيمة الاسمية عند الاستحقاق، خصم الضريبة،
    وبعدها بيوم خصم مصاريف الأوراق المالية (زي كشفك).
    """
    mat = row["maturity_date"]
    out = [
        {
            "date": row["issue_date"],
            "item": "خصم سعر الشراء",
            "amount": -round2(float(row["purchase_price"])),
        },
        {
            "date": mat,
            "item": "نزول القيمة الاسمية",
            "amount": float(row["face_value"]),
        },
        {
            "date": mat,
            "item": "خصم الضريبة",
            "amount": -round2(float(row["tax_amount"])),
        },
    ]
    if row.get("redemption_fee") is not None:
        out.append(
            {
                "date": mat + timedelta(days=1),
                "item": "خصم مصاريف أوراق مالية",
                "amount": -float(row["redemption_fee"]),
            }
        )
    return out


def is_settled(row: Dict[str, Any]) -> bool:
    """نزلت الفلوس: تاريخ النزول والضريبة متأكدين من الكشف."""
    return (
        row.get("actual_credit_date") is not None
        and row.get("actual_tax_debit") is not None
        and {"credit_date", "tax"} <= confirmed_fields(row)
    )


def realized_net(row: Dict[str, Any]) -> Optional[float]:
    """
    الربح المحقق من أرقام كشف الحساب فقط:
    المبلغ الاسمي المستلم - المبلغ المدفوع فعلاً - الضريبة الفعلية - الرسوم الفعلية.
    بيرجع None لو الأرقام الفعلية ناقصة.
    """
    if not is_settled(row) or not all_confirmed(row):
        return None
    paid = row.get("actual_purchase_debit")
    if paid is None:
        return None
    fees = row.get("actual_fees")
    if fees is None:
        return None
    return proceeds(row) - float(paid) - float(row["actual_tax_debit"]) - float(fees)


# ---------------------------------------------------------------------------
# التخزين
# ---------------------------------------------------------------------------
metadata = MetaData()

purchases = Table(
    C.LEDGER_TABLE_NAME,
    metadata,
    Column("id", Integer, primary_key=True, autoincrement=True),
    Column("created_on", Date, nullable=False),
    # بيانات الشراء (لقطة وقت الحفظ)
    Column("face_value", Float, nullable=False),
    Column("yield_rate", Float, nullable=False),
    Column("tenor_days", Integer, nullable=False),
    Column("tax_rate", Float, nullable=False),
    Column("purchase_price", Float, nullable=False),
    Column("gross_return", Float, nullable=False),
    Column("tax_amount", Float, nullable=False),
    # التواريخ الرسمية
    Column("issue_date", Date, nullable=False),
    Column("maturity_date", Date, nullable=False),
    # رسوم: None = غير معروف
    Column("purchase_fee", Float, nullable=True),
    Column("redemption_fee", Float, nullable=True),
    Column("custody_fee", Float, nullable=True),
    Column("fees_confirmed", Boolean, nullable=False, default=False),
    # أرقام وتواريخ كشف الحساب الفعلية (None لحد ما تتسجل)
    Column("actual_purchase_debit_date", Date, nullable=True),
    Column("actual_purchase_debit", Float, nullable=True),
    Column("actual_credit_date", Date, nullable=True),
    Column("actual_tax_debit", Float, nullable=True),
    Column("actual_fees", Float, nullable=True),
    Column("note", String, nullable=True),
    # بيع في السوق الثانوي (تقدير لحد ما يتأكد من الكشف)
    Column("sold_on", Date, nullable=True),
    Column("sale_price", Float, nullable=True),
    Column("sale_tax", Float, nullable=True),
    Column("sale_net", Float, nullable=True),
    # عمولة البيع (053): كانت بتضيع قبل كده، فربح الإذن المباع كان أعلى من الحقيقة.
    Column("sale_fee", Float, nullable=True),
    Column("actual_proceeds", Float, nullable=True),
    # تاريخ إرسال تنبيه الاستحقاق (مرة واحدة لكل أذن). NULL = لسه ما اتبعتش.
    Column("alerted_on", Date, nullable=True),
    # آخر مرحلة تنبيه اتبعتت: 1 = قبل الاستحقاق بيوم، 2 = يوم الاستحقاق. NULL = لسه ولا واحدة.
    Column("alert_stage", Integer, nullable=True),
    # القيم اللي اتأكدت من كشف الحساب واحدة واحدة (مفاتيح مفصولة بفاصلة). NULL = صف قديم.
    Column("confirmed_fields", String, nullable=True),
    # صاحب الإذن. في القاعدة uuid؛ هنا String(36) عشان يشتغل زي ما هو على sqlite في الاختبارات.
    Column("account_id", String(36), nullable=True),
    # رقم النسخة (002): بيزيد مع كل كتابة، من الموقع ومن الـ Worker، عشان عميل عنده
    # نسخة قديمة ما يكتبش فوق تعديل أحدث.
    Column("version", Integer, nullable=False, default=1),
    Column("updated_at", DateTime, nullable=True),
    # الحذف ناعم (014): الصف بيفضل ٣٠ يوم في المهملات، والحذف النهائي في الـ Worker.
    Column("deleted_at", DateTime, nullable=True),
)

_LEDGER_COLS = [c.name for c in purchases.columns]

# الأعمدة اللي التطبيق محتاجها فعلًا. المخطط ملك الترحيلات، فالفحص بيقول الناقص
# بالاسم بدل ما التطبيق ينشئ أو يشتغل على جدول ناقص.
_REQUIRED_COLUMNS = tuple(_LEDGER_COLS)


_ENGINES: Dict[str, Any] = {}
_ENSURED: "weakref.WeakSet" = weakref.WeakSet()
# الحساب اللي كل محرك اتحل عليه مرة واحدة، مش مع كل rerun في Streamlit.
_ACCOUNT_IDS: "weakref.WeakKeyDictionary" = weakref.WeakKeyDictionary()


def _admin_account_id_off_context(engine):
    """
    حساب الأدمن من اتصال مستقل من غير `app.account_id`.

    الاتصال ده مالوش هوية، فالسياسات بتحجب عنه كل صف. مع دور المالك (اللي بيشوف كل
    حاجة) بيرجع الحساب، ومع دور بايثون الجديد بيرجع None، وساعتها الإعداد
    `BILLS_ACCOUNT_ID` هو الطريق الوحيد. بيرجع None كمان لو جدول accounts مش موجود
    (قاعدة قبل المالتي يوزر).
    """
    import psycopg2

    url = engine.url.set(drivername="postgresql")
    conn = psycopg2.connect(
        url.render_as_string(hide_password=False),
        connect_timeout=C.LEDGER_DB_CONNECT_TIMEOUT,
    )
    try:
        with conn.cursor() as cur:
            cur.execute(
                "select id from accounts where is_admin order by created_at, id limit 1"
            )
            row = cur.fetchone()
    except psycopg2.errors.UndefinedTable:
        return None
    finally:
        conn.close()
    if row is None or row[0] is None:
        return None
    return str(row[0])


def _resolve_account_id(engine):
    """
    صاحب الدفتر: الحساب اللي الموقع بيخدمه.

    الترتيب: `BILLS_ACCOUNT_ID` من الإعداد الأول، وبعده حساب الأدمن الوحيد من القاعدة.
    الإعداد هو الطريق اللي بيشتغل مع دور قاعدة خاضع لـ RLS، لأن قراءة جدول accounts
    نفسها محجوبة من غير هوية، فالبحث عن الأدمن بيرجع صفر صف.

    ده اللي بيخلي كل قراءة وكتابة في الدفتر محصورة على حسابه: لو استعلام نسي الفلتر،
    صفوف العملاء بتظهر في محفظته. عشان كده الفلترة إجبارية، ومفيش حالة "شوف الكل".

    بترجع None في حالة واحدة بس: قاعدة قديمة لسه ما فيهاش جدول accounts أصلًا (قبل
    المالتي يوزر). ساعتها مفيش حساب تاني ممكن يملك صفوف، فمفيش حاجة تتفلتر. لو الجدول
    موجود ومفيش فيه حساب أدمن، دي مش "مفيش فلترة"، دي خطأ بيتوقف عنده بصراحة.
    """
    configured = db_access.configured_account_id()
    if configured:
        return configured

    from sqlalchemy import inspect, text

    if not db_access.is_postgres(engine):
        # sqlite في الاختبارات: نفس القاعدة القديمة، من غير RLS ولا هوية اتصال.
        if "accounts" not in inspect(engine).get_table_names():
            logger.warning(
                "ledger: no accounts table, single-account schema: the ledger is not filtered"
            )
            return None
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    "select id from accounts where is_admin order by created_at, id limit 1"
                )
            ).fetchone()
        if row is None or row[0] is None:
            raise LedgerUnavailable(
                "مفيش حساب أدمن في جدول accounts: الدفتر مش هيعرف يقرا مين صاحبه، ووقفنا بدل ما نعرض كل الصفوف."
            )
        return str(row[0])

    try:
        found = _admin_account_id_off_context(engine)
    except Exception as e:  # noqa: BLE001
        raise LedgerUnavailable(
            f"تعذر تحديد حساب الدفتر من القاعدة ({type(e).__name__}): اضبط BILLS_ACCOUNT_ID بحساب الموقع."
        ) from e
    if found is None:
        raise LedgerUnavailable(
            "مفيش حساب مقروء من القاعدة والدور الحالي محجوب بـ RLS: اضبط BILLS_ACCOUNT_ID "
            "بحساب id الموجود في جدول accounts، وإلا كل قراءة بترجع صفر صف."
        )
    return found


def _account_id_for(engine) -> Optional[str]:
    cached = _ACCOUNT_IDS.get(engine)
    if cached is not None:
        return cached
    resolved = _resolve_account_id(engine)
    _ACCOUNT_IDS[engine] = resolved
    return resolved


def alert_preference(kind: str, engine=None) -> bool:
    """
    هل نوع التنبيه ده مفعّل لصاحب الدفتر؟ (sql/022)

    موجودة هنا مش على LedgerStore عشان الـ workflow بتاع السحب يسأل قبل ما يبعت
    تنبيه عائد، من غير ما يبني دفتر كامل. الأنواع اللي مش بتتحكم فيها
    (security / account) بترجع True دايمًا: مفيش مفتاح ليها أصلًا.

    لو القاعدة مش متاحة أو الأعمدة لسه ما اتضافتش: True. تنبيه عن فلوسه أهم من
    إننا نمنعه بسبب قراءة تفضيل فشلت.
    """
    if kind not in ("market", "maturity"):
        return True
    column = "notify_market" if kind == "market" else "notify_maturity"
    try:
        from sqlalchemy import inspect, text

        eng = engine if engine is not None else _get_engine()
        account_id = _account_id_for(eng)
        if account_id is None:
            return True
        columns = {c["name"] for c in inspect(eng).get_columns("accounts")}
        if column not in columns:
            return True
        with eng.connect() as conn:
            row = conn.execute(
                text(f"select {column} from accounts where id = :id"),
                {"id": account_id},
            ).fetchone()
    except Exception as e:  # noqa: BLE001
        logger.warning(f"تعذر قراءة تفضيل التنبيه ({type(e).__name__}): هنعتبره مفعّل")
        return True
    return True if row is None else bool(row[0])


def _get_engine():
    """محرك PostgreSQL فقط (من غير بديل) بمهل قصيرة عشان الواجهة ماتعلقش لو القاعدة بطيئة."""
    uri = os.environ.get("POSTGRES_URI")
    if not uri:
        raise LedgerUnavailable("POSTGRES_URI غير مضبوط")
    # السائق صريح (psycopg2) عشان SQLAlchemy 2.1+ بتستخدم psycopg (v3) لو الرابط postgresql:// من غير سائق
    uri = db_access.psycopg2_url(uri)
    try:
        eng = _ENGINES.get(uri)
        if eng is None:
            # The one place an engine is built (db_access.connect_engine), so the
            # RLS check runs here too. This path used to call create_engine itself
            # and skipped require_rls entirely: the app could run on the owner's
            # connection and nothing said so.
            eng = db_access.connect_engine(
                uri,
                purpose="ledger",
                pool_size=2,
                max_overflow=0,
                pool_timeout=C.LEDGER_DB_POOL_TIMEOUT,
                pool_pre_ping=True,
                pool_recycle=1800,
                connect_args={
                    "connect_timeout": C.LEDGER_DB_CONNECT_TIMEOUT,
                    "options": f"-c statement_timeout={C.LEDGER_DB_STATEMENT_TIMEOUT_MS}",
                },
            )
            _ENGINES[uri] = eng
        return eng
    except Exception as e:  # noqa: BLE001
        raise LedgerUnavailable(
            f"تعذر الاتصال بقاعدة البيانات: {type(e).__name__}"
        ) from e


class LedgerStore:
    def __init__(self, engine=None, account_id=None):
        # engine بيتمرر في الاختبارات بس. في التشغيل العادي بيتجاب من PostgreSQL.
        self.engine = engine if engine is not None else _get_engine()
        # المخطط ملك الترحيلات: بنفحصه مرة واحدة لكل محرك، ومابننشئش أي جدول هنا.
        # الدور الجديد لبايثون ماعندوش CREATE، والإنشاء وقت التشغيل كان بيخفي أي
        # ترحيل ناقص لحد ما استعلام يفشل في نص الليل.
        try:
            if self.engine not in _ENSURED:  # مرة واحدة لكل محرك، مش مع كل rerun
                db_access.require_schema(
                    self.engine,
                    purchases.name,
                    _REQUIRED_COLUMNS,
                    migration="ترحيلات api/sql (002 ثم 014)",
                )
                _ENSURED.add(self.engine)
        except db_access.SchemaMissing as e:
            raise LedgerUnavailable(str(e)) from e
        except Exception as e:  # noqa: BLE001
            raise LedgerUnavailable(f"تعذر فحص جدول الدفتر: {type(e).__name__}") from e
        # صاحب الدفتر. بيتحل من القاعدة مرة واحدة لكل محرك، وممكن يتحدد صراحة في الاختبارات.
        # فشل الاتصال هنا بيتحوّل لنفس رسالة القاعدة غير المتاحة، مش استثناء سائق خام.
        try:
            self.account_id = (
                account_id if account_id is not None else _account_id_for(self.engine)
            )
        except LedgerUnavailable:
            raise
        except Exception as e:  # noqa: BLE001
            raise LedgerUnavailable(
                f"تعذر تحديد صاحب الدفتر: {type(e).__name__}"
            ) from e
        # الهوية على كل اتصال: الدور الجديد خاضع لـ RLS، ومن غير app.account_id كل
        # استعلام بيرجع صفر صف، وده بيبان زي دفتر فاضي.
        if self.account_id is not None:
            db_access.apply_account_context(self.engine, self.account_id)

    def notification_prefs(self) -> Dict[str, bool]:
        """
        تفضيلات التنبيهات لصاحب الدفتر (sql/022).

        النوعان اللي بيتحكموا فيهما: market (تنبيهات العائد المشتركة) وmaturity
        (استحقاق أذون محفظته). رسائل الأمان والحساب مش هنا ومابيتوقفوش أبدًا.

        لو الأعمدة مش موجودة (قاعدة لسه ما اتنفذتش عليها 022) أو القاعدة مش متاحة:
        الكل مفعّل، لأن تنبيه عن فلوسه أهم من إننا نمنعه بسبب تعذّر قراءة التفضيل.
        """
        default = {"market": True, "maturity": True}
        if self.account_id is None:
            return default
        from sqlalchemy import inspect, text

        try:
            columns = {c["name"] for c in inspect(self.engine).get_columns("accounts")}
            if not {"notify_market", "notify_maturity"} <= columns:
                return default
            with self.engine.connect() as conn:
                row = conn.execute(
                    text(
                        "select notify_market, notify_maturity from accounts where id = :id"
                    ),
                    {"id": self.account_id},
                ).fetchone()
        except Exception as e:  # noqa: BLE001
            logger.warning(
                f"تعذر قراءة تفضيلات التنبيهات ({type(e).__name__}): هنعتبر الكل مفعّل"
            )
            return default
        if row is None:
            return default
        return {"market": bool(row[0]), "maturity": bool(row[1])}

    def _guard_write(self) -> None:
        """بوابة واحدة لكل كتابة: وضع الطوارئ بيتقفل هنا، مش في كل زرار لوحده."""
        message = db_access.write_blocked()
        if message:
            raise LedgerReadOnly(message)

    def _run_write(self, work):
        """ينفّذ كتابة، ولو القاعدة نفسها بترفض الكتابة بيرفع رسالة وضع القراءة.

        الكتابة وزيادة رقم نسخة السنابشوت (049) في نفس المعاملة: لو الكتابة
        اترجعت الزيادة بترجع معاها، ولو اتعملت commit الزيادة بتبقى جزء منها.
        قبل كده كتابة من الموقع كانت بتسيب كاش الـ API قديم، والسنابشوت يفضل
        بيقول بيانات قديمة لحد ما كتابة تانية من الـ API تصحّحه بالصدفة.
        """
        self._guard_write()
        try:
            with self.engine.begin() as conn:
                result = work(conn)
                self._bump_snapshot(conn)
                return result
        except LedgerUnavailable:
            raise
        except Exception as e:  # noqa: BLE001
            if db_access.looks_read_only(e):
                raise LedgerReadOnly(db_access.READ_ONLY_MESSAGE) from e
            raise

    def _bump_snapshot(self, conn) -> None:
        """زيادة رقم نسخة سنابشوت صاحب الدفتر بعد الكتابة، في نفس المعاملة.

        الرقم ده هو اللي بيقول للـ API إن الكاش اللي في Redis بايت (049).
        الجدول والدالة بيتعملوا بترحيل 049، والترحيلات بتتنفّذ بإيد: قاعدة لسه
        ماعندهاش 049 معناها الـ API مش بيستخدم كاش أصلًا، فالتخطي هنا مسموح -
        نفس قاعدة tolerateMissingGeneration في api/src/snapshot-generation.ts.
        أي خطأ تاني (صلاحية مرفوضة مثلًا) بيرجع يترفع: كتابة من غير زيادتها هي
        السنابشوت القديم اللي الميكانيزم ده موجود عشان يمنعه.
        """
        if self.account_id is None:
            return
        if getattr(getattr(self.engine, "dialect", None), "name", "") != "postgresql":
            # SQLite المحلية (نسخة القراءة الاحتياطية) ماعندهاش الجدول أصلًا.
            return
        try:
            # savepoint: من غيره أي خطأ جوه المعاملة بيلغيها كلها في PostgreSQL
            with conn.begin_nested():
                conn.execute(
                    text("select snapshot_generation_bump(cast(:id as uuid))"),
                    {"id": self.account_id},
                )
        except Exception as e:  # noqa: BLE001
            if not _generation_schema_missing(e):
                raise
            logger.warning(
                "ترحيل 049 مش منفّذ على القاعدة: الكتابة اتحفظت من غير زيادة "
                "رقم نسخة السنابشوت."
            )

    def _scoped(self, stmt):
        """
        كل استعلام على الدفتر بيعدي من هنا: صفوف حساب واحد بس.

        لو الحساب مش معروف (قاعدة قديمة من غير جدول accounts) مفيش فلتر، وده آمن
        لأنه ساعتها مفيش حساب تاني في القاعدة. في أي حالة تانية الفلتر موجود.
        """
        # المحذوف ناعم مش جزء من الدفتر: الـ Worker بيستبعده، والموقع لازم يشوف نفس
        # الحقيقة، وإلا الإذن اللي اتمسح من التطبيق يفضل ظاهر هنا.
        stmt = stmt.where(purchases.c.deleted_at.is_(None))
        if self.account_id is None:
            return stmt
        return stmt.where(purchases.c.account_id == self.account_id)

    def mark_alerted(self, row_id: int, when: date, stage: int = 2) -> None:
        self.update_row(row_id, {"alerted_on": when, "alert_stage": stage})

    def add(self, data: Dict[str, Any]) -> int:
        # من غير حساب مفيش إضافة. القاعدة بترفض account_id فاضي بـ NOT NULL، ورسالة
        # القاعدة مش بتقول للمستخدم يعمل إيه، ولا بتبان زي مشكلة إعداد. الرسالة دي
        # بتقول السبب والعلاج قبل أي استعلام.
        if self.account_id is None:
            raise LedgerUnavailable(
                "مش قادرين نحدد صاحب الدفتر، فمفيش إذن بيتسجل من غير حساب: "
                "اضبط BILLS_ACCOUNT_ID بـ id الحساب في جدول accounts، "
                "أو تأكد إن فيه حساب أدمن واحد في الجدول."
            )
        values = {k: v for k, v in data.items() if k in _LEDGER_COLS and k != "id"}
        values.setdefault("confirmed_fields", "")  # صف جديد: ولا قيمة متأكدة لسه
        # الصف بيخص صاحب الدفتر صراحة، مش اعتمادًا على trigger القاعدة.
        values["account_id"] = self.account_id
        values["version"] = 1
        values["updated_at"] = func.now()

        def _insert(conn):
            # سقف أمان ضد النمو بلا حدود: بيمنع الإضافة الجديدة بس، ومابيمسحش ولا بيعدّل أي صف قديم
            total = conn.execute(
                self._scoped(select(func.count()).select_from(purchases))
            ).scalar()
            if int(total or 0) >= C.LEDGER_MAX_ROWS:
                raise ValueError("LEDGER_MAX_ROWS reached")
            res = conn.execute(insert(purchases).values(**values))
            return int(res.inserted_primary_key[0])

        return self._run_write(_insert)

    def list_all(self) -> List[Dict[str, Any]]:
        with self.engine.connect() as conn:
            rows = conn.execute(
                self._scoped(select(purchases)).order_by(
                    purchases.c.issue_date.desc(), purchases.c.id.desc()
                )
            ).mappings()
            return [dict(r) for r in rows]

    def list_strip_rows(self, include_amounts: bool = False) -> List[Dict[str, Any]]:
        """
        قراءة ضيقة لشريط "محفظتي" في أول الصفحة (من غير كلمة مرور).
        بتجيب بس اللي يلزم لرقم الأذن وتاريخ الاستحقاق وحالته (مفتوح/اتباع/نزلت فلوسه).
        مبيتقراش أي مبلغ إلا لو include_amounts=True، واللي بيطلبه لازم يكون داخل بالباسورد.
        """
        c = purchases.c
        cols = [
            c.id,
            c.maturity_date,
            c.sold_on,
            c.actual_credit_date,
            c.confirmed_fields,
            # بنعرف هل متسجل ولا لأ من غير ما نقرا الرقم نفسه
            c.actual_tax_debit.isnot(None).label("tax_known"),
        ]
        if include_amounts:
            cols.append(c.face_value)
        with self.engine.connect() as conn:
            res = conn.execute(self._scoped(select(*cols)).order_by(c.id)).mappings()
            out = []
            for r in res:
                d = dict(r)
                # is_settled بتفحص "مش None" بس: قيمة بديلة من غير مبلغ حقيقي
                d["actual_tax_debit"] = 0.0 if d.pop("tax_known") else None
                out.append(d)
            return out

    def fee_settings_for(self, on_date: date) -> Dict[str, float]:
        """أحدث صف سريان في bill_fee_settings لتاريخ معيّن، وإلا الثوابت."""
        try:
            with self.engine.connect() as conn:
                row = (
                    conn.execute(
                        text(
                            "select purchase_rate, redemption_rate, custody_annual_rate, "
                            "purchase_cap, redemption_cap from bill_fee_settings "
                            "where effective_on <= :d order by effective_on desc limit 1"
                        ),
                        {"d": on_date},
                    )
                    .mappings()
                    .first()
                )
        except Exception:  # noqa: BLE001 - جدول مش موجود على قاعدة قديمة
            logger.warning(
                "bill_fee_settings غير مقروء؛ الحساب على الثوابت", exc_info=True
            )
            return dict(FEE_SETTINGS_FALLBACK)
        if not row:
            return dict(FEE_SETTINGS_FALLBACK)
        return {k: float(row[k]) for k in FEE_SETTINGS_FALLBACK}

    def update_row(
        self,
        row_id: int,
        data: Dict[str, Any],
        expected_version: Optional[int] = None,
    ) -> None:
        # version وupdated_at مش من الإدخال: بيتحسبوا هنا. من غير الزيادة دي، عميل
        # عنده نسخة قديمة بيعدّل فوق تعديل أحدث، والفرق بيضيع في صمت.
        #
        # «version» اللي جاية جوه data هي نسخة القارئ، مش قيمة بتتكتب: بتتحول لشرط
        # على الصف (٢٧)، فلو حد عدّل بعده التعديل بيترفض بدل ما يكتب فوقه.
        raw = dict(data)
        expected = (
            expected_version
            if expected_version is not None
            else raw.pop("version", None)
        )
        values = {
            k: v
            for k, v in raw.items()
            if k in _LEDGER_COLS
            and k not in ("id", "version", "updated_at", "deleted_at")
        }
        values["version"] = purchases.c.version + 1
        values["updated_at"] = func.now()

        def _update(conn):
            stmt = update(purchases).where(purchases.c.id == row_id)
            if expected is not None:
                stmt = stmt.where(purchases.c.version == int(expected))
            result = conn.execute(self._scoped(stmt).values(**values))
            # صف مش موجود (اتمسح أو الرقم غلط) كان بيرجع بنجاح من غير ما
            # يلمس حاجة، والنداء اللي فوقه بيعتبر ده نجاح - وmark_alerted
            # راكبة على نفس الاستدعاء. دلوقتي بنرفع استثناء.
            if result.rowcount == 0:
                still_there = conn.execute(
                    self._scoped(select(purchases.c.id).where(purchases.c.id == row_id))
                ).first()
                if still_there is not None and expected is not None:
                    raise VersionConflict(
                        "الإذن اتعدّل بعد ما الشاشة قرأته. حدّث الصفحة وشوف "
                        "القيمة الجديدة قبل ما تحفظ تاني."
                    )
                raise RowNotFound(f"الصف {row_id} مش موجود، فمفيش حاجة اتعدّلت.")

        self._run_write(_update)

    def delete_row(self, row_id: int) -> None:
        """حذف ناعم: الصف بيروح للمهملات ٣٠ يوم، والحذف النهائي في الـ Worker.

        الموقع ما بيمسحش صفوف خالص، ودور القاعدة ماعندوش DELETE: بينقل الصف للمهملات
        بنفس اللي الـ Worker بيعمله (deleted_at + رقم نسخة جديد + نسخة استرداد)،
        فالحذف من الموقع ما بيسيبش الـ Worker شايف صفًا حيًّا ولا بيضيّع استرداد.
        """
        c = purchases.c

        def _soft_delete(conn):
            result = conn.execute(
                self._scoped(update(purchases).where(c.id == row_id)).values(
                    deleted_at=func.now(),
                    version=c.version + 1,
                    updated_at=func.now(),
                )
            )
            if not result.rowcount:
                raise LedgerUnavailable("الإذن مش موجود أو مش من حقك.")
            self._export_deleted(conn, row_id)

        self._run_write(_soft_delete)

    def _export_deleted(self, conn, row_id: int) -> bool:
        """نسخة الاسترداد في deleted_bill_exports (011)، زي الـ Worker بالظبط.

        لو الجدول مش موجود أو الصلاحية مرفوضة: تحذير والحذف بيكمل، لأن الصف أصلًا
        في المهملات ومش ضايع. اللي بيضيع هو النسخة اللي بتتبعت في تصدير الحساب.
        """
        from sqlalchemy import text

        row = (
            conn.execute(select(purchases).where(purchases.c.id == row_id))
            .mappings()
            .first()
        )
        if row is None:
            return False
        payload = json.dumps(
            {
                key: (value.isoformat() if hasattr(value, "isoformat") else value)
                for key, value in dict(row).items()
            },
            ensure_ascii=False,
        )
        values = {
            "account_id": row["account_id"],
            "bill_id": row["id"],
            "row_data": payload,
        }
        statement = (
            "insert into deleted_bill_exports (account_id, bill_id, row_data) "
            "values (:account_id, :bill_id, cast(:row_data as jsonb))"
            if db_access.is_postgres(self.engine)
            else "insert into deleted_bill_exports (account_id, bill_id, row_data) "
            "values (:account_id, :bill_id, :row_data)"
        )
        try:
            with conn.begin_nested():
                conn.execute(text(statement), values)
        except Exception as e:  # noqa: BLE001
            logger.warning(
                "تعذر حفظ نسخة استرداد الإذن المحذوف (%s): الصف في المهملات، والنسخة ناقصة",
                type(e).__name__,
            )
            return False
        return True

    def version_stamp(self) -> int:
        """رقم نسخة الدفتر: أعلى رقم نسخة بين الأذون الحالية، بيتعرض في الواجهة."""
        with self.engine.connect() as conn:
            value = conn.execute(
                self._scoped(select(func.coalesce(func.max(purchases.c.version), 0)))
            ).scalar()
        return int(value or 0)


@dataclass
class Summary:
    open_count: int
    realized_net_by_year: Dict[int, float]  # حسب سنة نزول الفلوس (من الكشف فقط)
    realized_report_by_year: Dict[int, Dict[str, float]]  # تقرير السنة (من الكشف فقط)
    unsettled_past_maturity: int
    unconfirmed_fee_rows: int


def summarize(rows: List[Dict[str, Any]], today: date) -> Summary:
    open_rows = [r for r in rows if not is_settled(r)]
    real_year: Dict[int, float] = {}
    report: Dict[int, Dict[str, float]] = {}
    for r in rows:
        if is_settled(r):
            rn = realized_net(r)
            if rn is not None:
                y = period_date(r).year
                real_year[y] = real_year.get(y, 0.0) + rn
                d = report.setdefault(
                    y, {"count": 0, "gross": 0.0, "tax": 0.0, "fees": 0.0, "net": 0.0}
                )
                d["count"] += 1
                d["gross"] += proceeds(r) - float(r["actual_purchase_debit"])
                d["tax"] += float(r["actual_tax_debit"])
                d["fees"] += float(r["actual_fees"])
                d["net"] += rn
    return Summary(
        open_count=len(open_rows),
        realized_net_by_year=dict(sorted(real_year.items())),
        realized_report_by_year=dict(sorted(report.items())),
        unsettled_past_maturity=sum(1 for r in open_rows if r["maturity_date"] < today),
        unconfirmed_fee_rows=sum(1 for r in rows if not fees_complete(r)),
    )


@dataclass
class AnnualReport:
    year: int
    half: Optional[int]
    entered: List[Dict[str, Any]]  # الأذون اللي اتسجلت (إصدارها) في السنة
    realized_rows: List[Dict[str, Any]]  # اللي نزلت فلوسها في السنة (من الكشف)
    count: int
    gross: float
    tax: float
    fees: float
    net: float  # الصافي النهائي المحقق بعد الضرايب والرسوم
    open_from_year: List[Dict[str, Any]]  # اتسجلت في السنة ولسه مفتوحة (تقدير)
    open_expected_net: float
    realized_missing_numbers: int  # نزلت فلوسها بس أرقام الكشف ناقصة


def period_label(year: int, half: Optional[int]) -> str:
    if half == 1:
        return f"{year} H1"
    if half == 2:
        return f"{year} H2"
    return str(year)


def _in_period(d: date, year: int, half: Optional[int]) -> bool:
    if d.year != year:
        return False
    if half is None:
        return True
    return (d.month <= 6) if half == 1 else (d.month >= 7)


def period_date(row: Dict[str, Any]) -> date:
    """
    التاريخ اللي بيتحدد بيه تقرير الأذن.

    المباع في السوق الثانوي: تاريخ البيع. اللي نزلت فلوسه فعلًا: تاريخ نزول
    الفلوس من الكشف، لأن ده اليوم اللي الربح اتحقق فيه فعلًا. اللي لسه مفتوح:
    تاريخ الاستحقاق الرسمي.

    قبل كده كان الكل بتاريخ الاستحقاق، فأذن استحقاقه ٣١/١٢/٢٠٢٦ ونزلت فلوسه
    ٢/١/٢٠٢٧ كان بيحط ١٥٨٬٩٠٠ في تقرير ٢٠٢٦ وصفر في ٢٠٢٧ - عكس اللي التعليق
    نفسه بيقوله.
    """
    if is_sold(row):
        return row["sold_on"]
    credit = row.get("actual_credit_date")
    if is_settled(row) and credit is not None:
        return credit
    return row["maturity_date"]


def annual_report(
    rows: List[Dict[str, Any]], year: int, half: Optional[int] = None
) -> AnnualReport:
    """
    تقرير سنة (أو نصف سنة): الأذن بيتحسب في الفترة اللي فيها تاريخ استحقاقه (period_date).
    - half=1 (يناير-يونيو) أو half=2 (يوليو-ديسمبر) بنفس الأساس.
    - الربح المحقق من أرقام كشف الحساب بس. الأذن اللي استحقاقه في الفترة ولسه مفيش له
      أرقام كشف بيظهر منفصل كتقدير ومش بيدخل في الصافي المحقق.
    """
    entered = [r for r in rows if _in_period(period_date(r), year, half)]
    realized_rows = [
        r for r in entered if is_settled(r) and realized_net(r) is not None
    ]
    gross = sum(proceeds(r) - float(r["actual_purchase_debit"]) for r in realized_rows)
    tax = sum(float(r["actual_tax_debit"]) for r in realized_rows)
    fees = sum(float(r["actual_fees"]) for r in realized_rows)
    net = sum(realized_net(r) for r in realized_rows)
    open_rows = [r for r in entered if not is_settled(r)]
    missing = sum(1 for r in entered if is_settled(r) and realized_net(r) is None)
    return AnnualReport(
        year=year,
        half=half,
        entered=entered,
        realized_rows=realized_rows,
        count=len(realized_rows),
        gross=gross,
        tax=tax,
        fees=fees,
        net=net,
        open_from_year=open_rows,
        open_expected_net=sum(round2(expected_net(r)) for r in open_rows),
        realized_missing_numbers=missing,
    )


# الرسوم الافتراضية لو مفيش صف سريان في bill_fee_settings.
FEE_SETTINGS_FALLBACK: Dict[str, float] = {
    "purchase_rate": C.LEDGER_PURCHASE_FEE_RATE,
    "redemption_rate": C.LEDGER_REDEMPTION_FEE_RATE,
    "custody_annual_rate": C.LEDGER_CUSTODY_ANNUAL_RATE,
    "purchase_cap": C.LEDGER_PURCHASE_FEE_CAP,
    "redemption_cap": C.LEDGER_REDEMPTION_FEE_CAP,
}


def read_fee_settings(on_date: date, store: Any = None) -> Dict[str, float]:
    """رسوم تاريخ معيّن من bill_fee_settings، وإلا الثوابت.

    الموقع كان بيحسب الرسوم من ثوابت في الكود، والتطبيق من الجدول، فأي نسبة
    بيحفظها من شاشة «إعدادات الرسوم» كانت بتحكم التطبيق لوحده. دلوقتي الاتنين
    بيقروا نفس الصف، والثوابت بقت احتياطي لو مفيش صف سريان.
    """
    if store is None:
        try:
            store = LedgerStore()
        except LedgerUnavailable:
            return dict(FEE_SETTINGS_FALLBACK)
    try:
        return store.fee_settings_for(on_date)
    except Exception:  # noqa: BLE001 - أي عطل في القراءة يرجّع الاحتياطي
        logger.warning(
            "تعذّر قراءة bill_fee_settings؛ الحساب على الثوابت", exc_info=True
        )
        return dict(FEE_SETTINGS_FALLBACK)


def fee_estimates(
    face_value: float, days: int, settings: Optional[Dict[str, float]] = None
) -> Dict[str, float]:
    """كل رسوم البنك التقديرية لأذن واحد (الشراء + الاستحقاق + الحفظ) ومجموعها."""
    s = settings or FEE_SETTINGS_FALLBACK
    pf = round2(min(face_value * s["purchase_rate"], s["purchase_cap"]))
    rf = round2(min(face_value * s["redemption_rate"], s["redemption_cap"]))
    cf = round2(face_value * s["custody_annual_rate"] * days / C.DAYS_IN_YEAR)
    return {
        "purchase": pf,
        "redemption": rf,
        "custody": cf,
        "total": round(pf + rf + cf, 2),
    }


def _csv_safe(v: Any) -> Any:
    """نص بيبدأ بـ = + - @ ممكن Excel يعتبره معادلة: بنحط قدامه ' عشان يتعرض كنص.

    الفحص على أول حرف غير مسافة: القيمة اللي بتبدأ بمسافات بعدين = بتعدي الفحص
    القديم وتوصل Excel كمعادلة في بعض برامج الاستيراد اللي بتقص المسافات. المسافات
    نفسها بتفضل زي ما هي، بنضيف ' قدامها بس.
    """
    if isinstance(v, str):
        head = v.lstrip()[:1] or v[:1]
        if head in ("=", "+", "-", "@") or v[:1] in ("\t", "\r"):
            return "'" + v
    return v


def rows_to_csv(rows: List[Dict[str, Any]]) -> str:
    """كل أعمدة الدفتر كـ CSV (الرسوم غير المعروفة بتتساب فاضية، مش صفر)."""
    import csv
    import io

    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(_LEDGER_COLS)
    for r in rows:
        w.writerow(
            ["" if r.get(c) is None else _csv_safe(r.get(c)) for c in _LEDGER_COLS]
        )
    return buf.getvalue()


def number_rows(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    رقم العرض للأذون: 1 و2 و3... بترتيب التسجيل، من الأذون الموجودة فعلاً.
    ده للعرض بس. رقم القاعدة (id) بيفضل زي ما هو ومابيتغيرش، فلو اتمسح أذن
    الأرقام بتتحسب من جديد، ولو اتمسحوا كلهم الأذن الجديد بيبقى رقم 1.
    """
    for n, r in enumerate(sorted(rows, key=lambda x: x["id"]), start=1):
        r["no"] = n
    return rows


def display_no(r: Dict[str, Any]) -> int:
    """رقم الإذن المعروض: الـid نفسه، زي التطبيق.

    قبل كده كان رقم صف في القائمة (number_rows بترقّم بالترتيب)، فحذف إذن كان
    بيعيد ترقيم اللي بعده، والإذن نفسه يتغيّر رقمه بين شاشتين أو بين يومين. الـid
    ثابت ومن نفس المصدر اللي التطبيق بيعرض منه، فالاتنين بيتكلموا عن نفس الرقم.
    """
    return int(r["id"])


def _numbers_by_id(rows: List[Dict[str, Any]]) -> Dict[int, int]:
    return {
        r["id"]: n for n, r in enumerate(sorted(rows, key=lambda x: x["id"]), start=1)
    }


def report_to_csv(rep: "AnnualReport") -> str:
    """التقرير السنوي كـ CSV: الأذون اللي نزلت فلوسها في السنة + سطر الإجمالي."""
    import csv
    import io

    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(
        ["no", "tenor_days", "face_value", "credit_date", "gross", "tax", "fees", "net"]
    )
    for r in rep.realized_rows:
        w.writerow(
            [
                display_no(r),
                r["tenor_days"],
                r["face_value"],
                r["actual_credit_date"],
                round2(proceeds(r) - float(r["actual_purchase_debit"])),
                r["actual_tax_debit"],
                r["actual_fees"],
                round2(realized_net(r)),
            ]
        )
    w.writerow(
        [
            f"total {period_label(rep.year, rep.half)}",
            rep.count,
            "",
            "",
            round(rep.gross, 2),
            round(rep.tax, 2),
            round(rep.fees, 2),
            round(rep.net, 2),
        ]
    )
    return buf.getvalue()


# ---------------------------------------------------------------------------
# ملخص الصفحة والخط الزمني
# ---------------------------------------------------------------------------
STATUS_OPEN = "open"
STATUS_NEAR = "near"
STATUS_OVERDUE = "overdue"
STATUS_SETTLED = "settled"
STATUS_SOLD = "sold"

STATUS_LABELS = {
    STATUS_OPEN: "مفتوح",
    STATUS_NEAR: "يقترب من الاستحقاق",
    STATUS_OVERDUE: "استحق دون تسجيل أرقام كشف",
    STATUS_SETTLED: "تم إيداع قيمته (من كشف الحساب)",
    STATUS_SOLD: "تم بيعه (تقدير)",
}


def bill_status(row: Dict[str, Any], today: date) -> str:
    if is_settled(row):
        return STATUS_SETTLED
    if is_sold(row):
        return STATUS_SOLD
    days_left = (row["maturity_date"] - today).days
    if days_left < 0:
        return STATUS_OVERDUE
    if days_left <= C.LEDGER_NEAR_MATURITY_DAYS:
        return STATUS_NEAR
    return STATUS_OPEN


def is_open(row: Dict[str, Any]) -> bool:
    return not is_settled(row) and not is_sold(row)


def sale_matches_bill(
    inputs: Any, row: Dict[str, Any], purchase_date: Optional[date] = None
) -> Optional[str]:
    """سبب عدم تطابق أرقام البيع مع الإذن المختار، أو None لو مطابق.

    أرقام البيع بتيجي من حاسبة البيع الثانوي (مكتوبة هناك)، والكتابة بتحصل على
    الإذن المختار من القائمة. من غير الفحص ده ممكن بيع إذن 364 يوم يتسجل على إذن
    91 يوم، والربح المحقق في المحفظة يبقى غلط من غير أي خطأ ظاهر.
    """
    face = getattr(inputs, "face_value", None)
    tenor = getattr(inputs, "original_tenor", None)
    row_face = row.get("face_value")
    row_tenor = row.get("tenor_days")
    if face is not None and row_face is not None and float(face) != float(row_face):
        return (
            f"الإذن المختار قيمته الاسمية {float(row_face):,.0f} جنيه، "
            f"والحاسبة حُسبت على {float(face):,.0f} جنيه."
        )
    if tenor is not None and row_tenor is not None and int(tenor) != int(row_tenor):
        return (
            f"الإذن المختار أجله {int(row_tenor)} يوم، "
            f"والحاسبة حُسبت على {int(tenor)} يوم."
        )
    # العائد الأصلي وتاريخ الإصدار كمان: إذنين بنفس الاسمية ونفس الأجل وبيختلفوا
    # في العائد أو الإصدار مش نفس الإذن، والربح المحقق بيتحسب من عائد الإذن
    # الحقيقي مش من اللي الحاسبة افترضته.
    original_yield = getattr(inputs, "original_yield", None)
    row_yield = row.get("yield_rate")
    if (
        original_yield is not None
        and row_yield is not None
        and abs(float(original_yield) - float(row_yield)) > 0.0005
    ):
        return (
            f"الإذن المختار عائده {float(row_yield):.3f}%، "
            f"والحاسبة حُسبت على {float(original_yield):.3f}%."
        )
    # تاريخ الشراء اللي الحاسبة حسبت عليه (تاريخ البيع − أيام الاحتفاظ) مقابل
    # إصدار الإذن المختار. سبعة أيام سماحية عشان فرق نهاية الأسبوع والعطلات؛
    # الفرق الأكبر معناه إذن تاني بنفس الاسمية والأجل والعائد.
    row_issue = row.get("issue_date")
    if purchase_date is not None and row_issue is not None:
        left = (
            purchase_date.date()
            if isinstance(purchase_date, datetime)
            else purchase_date
        )
        right = row_issue.date() if isinstance(row_issue, datetime) else row_issue
        if abs((left - right).days) > 7:
            return (
                f"الإذن المختار إصداره {right.strftime('%d/%m/%Y')}، "
                f"والحاسبة حُسبت على شراء في {left.strftime('%d/%m/%Y')}."
            )
    return None


def top_summary(rows: List[Dict[str, Any]], today: date) -> Dict[str, Any]:
    """3 أرقام الصفحة: المستثمر، الصافي المتوقع، أقرب استحقاق (كلها للأذون المفتوحة)."""
    open_rows = [r for r in rows if is_open(r)]
    invested = sum(
        float(
            r["actual_purchase_debit"]
            if r.get("actual_purchase_debit") is not None
            else r["purchase_price"]
        )
        for r in open_rows
    )
    upcoming = [r for r in open_rows if r["maturity_date"] >= today]
    pool = upcoming or open_rows
    nearest = min(pool, key=lambda r: r["maturity_date"]) if pool else None
    return {
        "open_count": len(open_rows),
        "invested": invested,
        # كام أذن مفتوح مبلغ شرائه مؤكد من الكشف (الباقي تقدير من الحاسبة)
        "invested_confirmed_count": sum(
            1 for r in open_rows if r.get("actual_purchase_debit") is not None
        ),
        "face_open": sum(float(r["face_value"]) for r in open_rows),
        "expected_net": sum(round2(expected_net(r)) for r in open_rows),
        "nearest": nearest,
        "nearest_days": (nearest["maturity_date"] - today).days if nearest else None,
    }


def timeline_items(rows: List[Dict[str, Any]], today: date) -> List[Dict[str, Any]]:
    """لكل أذن: شريط من الإصدار للاستحقاق، نسبة اللي عدّى، والحالة."""
    items = []
    nums = _numbers_by_id(rows)
    for r in rows:
        total = max((r["maturity_date"] - r["issue_date"]).days, 1)
        passed = (today - r["issue_date"]).days
        pct = max(0.0, min(100.0, passed / total * 100))
        st_ = bill_status(r, today)
        if st_ in (STATUS_SETTLED, STATUS_SOLD):
            pct = 100.0
        items.append(
            {
                "id": r["id"],
                "no": nums[r["id"]],
                "status": st_,
                "pct": round(pct, 1),
                "days_left": (r["maturity_date"] - today).days,
                "issue_date": r["issue_date"],
                "maturity_date": r["maturity_date"],
                "tenor_days": r["tenor_days"],
                "face_value": float(r["face_value"]),
                "yield_rate": float(r["yield_rate"]),
            }
        )
    items.sort(
        key=lambda i: (i["status"] in (STATUS_SETTLED, STATUS_SOLD), i["maturity_date"])
    )
    return items


def cap_timeline(items: List[Dict[str, Any]]):
    """للدفتر الكبير: المفتوح (لحد حد أقصى) وأحدث المنزّل بس. بيرجع (items, عدد المخفي)."""
    done = (STATUS_SETTLED, STATUS_SOLD)
    closed = [i for i in items if i["status"] in done]
    opened = [i for i in items if i["status"] not in done]
    keep_o = opened[: C.LEDGER_TIMELINE_MAX_OPEN]
    keep_c = sorted(closed, key=lambda i: i["maturity_date"], reverse=True)[
        : C.LEDGER_TIMELINE_MAX_CLOSED
    ]
    return keep_o + keep_c, len(items) - len(keep_o) - len(keep_c)


# ---------------------------------------------------------------------------
# تنبيه الاستحقاق (بيرجّع نصوص بس، الإرسال في scripts/ledger_maturity_alert.py)
# ---------------------------------------------------------------------------
STAGE_DAY_BEFORE = 1
STAGE_DUE_DAY = 2


def due_alerts(rows: List[Dict[str, Any]], today: date) -> List[Dict[str, Any]]:
    """
    تنبيهين لكل أذن مفتوح: قبل الاستحقاق بيوم (stage 1) ويوم الاستحقاق (stage 2).
    alert_stage بيمنع التكرار. لو يوم فات من غير تشغيل، التنبيه بيتبعت مرة واحدة في أول تشغيل
    وبيتعلّم متأخر (days_left < 0). لو الأذن اتسجل ويومه هو الاستحقاق، بيتبعت تنبيه اليوم بس.
    """
    out = []
    nums = _numbers_by_id(rows)
    for r in rows:
        if not is_open(r):
            continue
        done = r.get("alert_stage") or 0
        days_left = (r["maturity_date"] - today).days
        if days_left <= 0:
            stage = STAGE_DUE_DAY
        elif days_left == 1:
            stage = STAGE_DAY_BEFORE
        else:
            continue
        if done >= stage:
            continue
        out.append(
            {
                "id": r["id"],
                "no": nums[r["id"]],
                "stage": stage,
                "days_left": days_left,
                "maturity_date": r["maturity_date"],
                "face_value": float(r["face_value"]),
                "expected_tax": float(r["tax_amount"]),
                "expected_net": expected_net(r),
            }
        )
    out.sort(key=lambda a: a["maturity_date"])
    return out


def alert_text(a: Dict[str, Any]) -> str:
    d = a["days_left"]
    no = a["no"] if "no" in a else a["id"]
    when = _format_date(a["maturity_date"])
    if d < 0:
        head = (
            f"الإذن #{no} استحق منذ {_counted_days(-d)} ({when}) "
            "وأرقام كشفه لم تُسجَّل بعد"
        )
    elif d == 0:
        head = f"حان الآن موعد استحقاق الإذن #{no} ({when})"
    else:
        head = f"الإذن #{no} يستحق غدًا ({when})"
    return (
        f"⏰ {head}\n"
        f"القيمة الاسمية: {a['face_value']:,.2f} جنيه\n"
        f"الضريبة المتوقعة (تقدير): {a['expected_tax']:,.2f} جنيه\n"
        f"الصافي المتوقع (تقدير): {a['expected_net']:,.2f} جنيه"
    )


# ---------------------------------------------------------------------------
# عدّاد الاستحقاق الحي: الهدف بداية يوم الاستحقاق بتوقيت القاهرة
# ---------------------------------------------------------------------------
def maturity_epoch_ms(maturity: date) -> int:
    """لحظة بداية يوم الاستحقاق بتوقيت القاهرة (مع الـ DST الصح) كـ epoch بالميلي ثانية."""
    from datetime import datetime
    from datetime import time as dtime

    from timeutil import cairo_tz

    target = cairo_tz().localize(datetime.combine(maturity, dtime(0, 0)))
    return int(target.timestamp() * 1000)


def countdown_text(remaining_ms: int) -> str:
    """نفس صيغة الـ JavaScript بالظبط (الاتنين لازم يطلعوا نفس النص)."""
    neg = remaining_ms < 0
    minutes = abs(remaining_ms) // 60000
    d, rem = divmod(minutes, 1440)
    h, m = divmod(rem, 60)

    # «يوم واحد» و«يومان» و«٣ أيام» و«١١ يومًا»: الصيغة القديمة كانت بتقول
    # «متبقٍ 1 يومًا»، وده غلط في العربية.
    def days(n: int) -> str:
        if n == 1:
            return "يوم واحد"
        if n == 2:
            return "يومان"
        return f"{n} " + ("أيام" if 3 <= n <= 10 else "يومًا")

    if neg:
        return f"تأخّر {days(d)} {h} س" if d else f"تأخّر {h} س {m} د"
    if d:
        return f"متبقٍ {days(d)} {h} س {m} د"
    return f"متبقٍ {h} س {m} د" if h else f"متبقٍ {m} د"


def countdown_html(maturity: date, now_ms: int) -> str:
    t = maturity_epoch_ms(maturity)
    return f"<span class='cd' data-t='{t}'>{countdown_text(t - now_ms)}</span>"
