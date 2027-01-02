"""
Calculation functions for Treasury Bills yield and secondary sale analysis.
دوال الحساب لعوائد أذون الخزانة وتحليل البيع الثانوي.
"""

import decimal
import functools
import logging
from dataclasses import dataclass
from decimal import Decimal

import constants as C

from .models import (
    PrimaryYieldInput,
    PrimaryYieldResult,
    SecondarySaleInput,
    SecondarySaleResult,
)

# دقة الحساب: عالية عشان مفيش تقريب في النص، لكن جوه سياق محلي لكل حساب.
DECIMAL_PRECISION = 100


def _high_precision(func):
    """
    تشغيل الحساب بدقة عالية من غير تغيير إعداد decimal العام للعملية كلها.

    قبل كده كان الموديول بيضبط getcontext().prec عند الاستيراد، فأي كود تاني في
    نفس العملية (الدفتر، التقارير، قاعدة البيانات) كان بيتأثر من غير ما يطلب.
    """

    @functools.wraps(func)
    def wrapper(*args, **kwargs):
        with decimal.localcontext() as ctx:
            ctx.prec = DECIMAL_PRECISION
            return func(*args, **kwargs)

    return wrapper


logger = logging.getLogger(__name__)


@_high_precision
def calculate_primary_yield(
    inputs: PrimaryYieldInput,
) -> PrimaryYieldResult:
    """
    Calculate investment returns on Treasury Bills when purchased from the primary market.
    يحسب عوائد الاستثمار في أذون الخزانة عند الشراء من السوق الأولي.

    Args:
        inputs: Input parameters for the calculation

    Returns:
        PrimaryYieldResult containing calculation results

    Raises:
        ValueError: If inputs are invalid or calculation fails
    """
    try:
        logger.debug(f"بدء حساب العائد الأساسي بالبيانات: {inputs.model_dump()}")

        # Convert inputs to Decimal for high precision calculations
        try:
            face_value = Decimal(str(inputs.face_value))
            yield_rate = Decimal(str(inputs.yield_rate))
            tenor = Decimal(str(inputs.tenor))
            tax_rate = Decimal(str(inputs.tax_rate))
        except decimal.ConversionSyntax as e:
            # When conversion error occurs, throw a clear error instead of crashing
            error_msg = "المدخلات الرقمية غير صالحة. لا يمكن ترك الحقول فارغة."
            logger.error(f"{error_msg} | {e}")
            raise ValueError(error_msg) from e

        # Validate basic values
        if yield_rate <= 0:
            raise ValueError("يجب أن يكون معدل العائد رقمًا موجبًا")
        if tenor <= 0:
            raise ValueError("يجب أن تكون مدة الإذن أكبر من الصفر")

        # Calculate purchase price
        denominator = Decimal("1") + (
            yield_rate / Decimal("100") * tenor / Decimal(str(C.DAYS_IN_YEAR))
        )

        if denominator <= 0:
            raise ValueError("قيمة المقام غير صالحة في حساب سعر الشراء")

        # Normal calculation - always use the actual formula
        purchase_price = face_value / denominator
        gross_return = face_value - purchase_price
        tax_amount = gross_return * (tax_rate / Decimal("100"))
        net_return = gross_return - tax_amount

        real_profit_percentage = (
            (net_return / purchase_price) * Decimal("100")
            if purchase_price > Decimal("0")
            else Decimal("0")
        )

        result = PrimaryYieldResult(
            purchase_price=purchase_price,
            gross_return=gross_return,
            tax_amount=tax_amount,
            net_return=net_return,
            total_payout=face_value,
            real_profit_percentage=real_profit_percentage,
        )

        # F-12: the customer's own figures stay out of the log at INFO. app.py keeps
        # the root logger at WARNING, so this line only prints if something raises
        # the level - and then it is a deliberate act, not the default.
        logger.debug(f"تم حساب العائد الأساسي بنجاح. صافي الربح: {result.net_return}")
        return result

    except ZeroDivisionError:
        error_msg = "خطأ في الحساب: قسمة على صفر"
        logger.error(error_msg)
        raise ValueError(error_msg) from None
    except ValueError:
        # رسالة التحقق الحقيقية توصل للمستخدم زي ما هي، مش «خطأ غير متوقع»
        raise
    except Exception as e:
        error_msg = f"خطأ غير متوقع في حساب العائد الأساسي: {str(e)}"
        logger.error(error_msg, exc_info=True)
        raise ValueError(error_msg) from e


@dataclass(frozen=True)
class SaleFeeSettings:
    """إعدادات عمولة البيع، زي ما بتيجي من شاشة «إعدادات الرسوم».

    النسبة والحد الأدنى والحد الأقصى ونسبة الحفظ. القيم الافتراضية هي نفس
    اللي في الجدول لو مفيش إعدادات مقروءة.
    """

    sale_rate: Decimal = Decimal(str(C.SALE_FEE_RATE))
    sale_min: Decimal = Decimal(str(C.SALE_FEE_MIN))
    sale_max: Decimal = Decimal(str(C.SALE_FEE_MAX))
    custody_annual_rate: Decimal = Decimal(str(C.CUSTODY_ANNUAL_RATE))
    # رسم الشراء: الإذن اتشرى برسم، والربح هو اللي البيع جابه ناقص اللي الإذن
    # كلّفه. الدفتر والـAPI بيخصموه (money.ts saleProfit) والكارت هنا ماكانش
    # بيخصمه، فكان بيدي ربح أعلى من المحفظة بنفس الرسم.
    purchase_rate: Decimal = Decimal(str(C.LEDGER_PURCHASE_FEE_RATE))
    purchase_cap: Decimal = Decimal(str(C.LEDGER_PURCHASE_FEE_CAP))


DEFAULT_SALE_FEE_SETTINGS = SaleFeeSettings()


@_high_precision
def analyze_secondary_sale(
    inputs: SecondarySaleInput,
    fee_settings: SaleFeeSettings | None = None,
) -> SecondarySaleResult:
    """
    Analyze secondary market sale of Treasury Bills.
    تحليل بيع أذون الخزانة في السوق الثانوي.

    Args:
        inputs: Input parameters for the secondary sale analysis

    Returns:
        SecondarySaleResult containing analysis results

    Raises:
        ValueError: If inputs are invalid or calculation fails
    """
    try:
        logger.debug(f"بدء تحليل البيع الثانوي بالبيانات: {inputs.model_dump()}")

        # Convert inputs to Decimal for high precision calculations
        try:
            face_value = Decimal(str(inputs.face_value))
            original_yield = Decimal(str(inputs.original_yield))
            original_tenor = Decimal(str(inputs.original_tenor))
            holding_days = Decimal(str(inputs.holding_days))
            secondary_yield = Decimal(str(inputs.secondary_yield))
            tax_rate = Decimal(str(inputs.tax_rate))
        except decimal.ConversionSyntax as e:
            error_msg = "المدخلات الرقمية غير صالحة. لا يمكن ترك الحقول فارغة."
            logger.error(f"{error_msg} | {e}")
            raise ValueError(error_msg) from e

        # Validate inputs
        if holding_days >= original_tenor:
            raise ValueError("أيام الاحتفاظ يجب أن تكون أقل من أجل الإذن الأصلي")

        # Calculate original purchase price
        original_denominator = Decimal("1") + (
            original_yield
            / Decimal("100")
            * original_tenor
            / Decimal(str(C.DAYS_IN_YEAR))
        )
        original_purchase_price = face_value / original_denominator

        # Calculate remaining days
        remaining_days = original_tenor - holding_days

        # Calculate secondary sale price
        secondary_denominator = Decimal("1") + (
            secondary_yield
            / Decimal("100")
            * remaining_days
            / Decimal(str(C.DAYS_IN_YEAR))
        )
        sale_price = face_value / secondary_denominator

        # Calculate profits and taxes
        gross_profit = sale_price - original_purchase_price
        tax_amount = max(gross_profit * (tax_rate / Decimal("100")), Decimal("0"))

        # The two fees a sale before maturity carries, from the settings in
        # force: the sale commission (a rate of face with a floor and a ceiling)
        # and custody at an annual rate for the days held. No redemption fee:
        # that is charged when the face value is paid out, and on a sale the
        # buyer receives it, not the seller.
        settings = fee_settings or DEFAULT_SALE_FEE_SETTINGS
        sale_fee = min(
            max(face_value * settings.sale_rate, settings.sale_min),
            settings.sale_max,
        )
        sale_fee = sale_fee.quantize(Decimal("0.01"), rounding=decimal.ROUND_HALF_UP)
        custody_fee = (
            face_value
            * settings.custody_annual_rate
            * holding_days
            / Decimal(str(C.DAYS_IN_YEAR))
        ).quantize(Decimal("0.01"), rounding=decimal.ROUND_HALF_UP)

        purchase_fee = min(
            face_value * settings.purchase_rate, settings.purchase_cap
        ).quantize(Decimal("0.01"), rounding=decimal.ROUND_HALF_UP)
        net_profit = gross_profit - tax_amount - sale_fee - custody_fee - purchase_fee

        # Calculate period yield
        period_yield = (
            (net_profit / original_purchase_price) * Decimal("100")
            if original_purchase_price > Decimal("0")
            else Decimal("0")
        )

        result = SecondarySaleResult(
            original_purchase_price=original_purchase_price,
            sale_price=sale_price,
            gross_profit=gross_profit,
            tax_amount=tax_amount,
            sale_fee=sale_fee,
            custody_fee=custody_fee,
            purchase_fee=purchase_fee,
            net_profit=net_profit,
            period_yield=period_yield,
        )

        logger.info(f"تم تحليل البيع الثانوي بنجاح. صافي الربح: {result.net_profit}")
        return result

    except ZeroDivisionError:
        error_msg = "خطأ في الحساب: قسمة على صفر"
        logger.error(error_msg)
        raise ValueError(error_msg) from None
    except ValueError:
        # رسالة التحقق الحقيقية توصل للمستخدم زي ما هي، مش «خطأ غير متوقع»
        raise
    except Exception as e:
        error_msg = f"خطأ غير متوقع في تحليل البيع الثانوي: {str(e)}"
        logger.error(error_msg, exc_info=True)
        raise ValueError(error_msg) from e
