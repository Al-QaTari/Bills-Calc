"""
Data models for the Treasury Bills Calculator application.
نماذج البيانات لتطبيق حاسبة أذون الخزانة.
"""

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    NonNegativeFloat,
    PositiveFloat,
    field_validator,
)


class PrimaryYieldInput(BaseModel):
    """
    Model representing inputs for the primary yield calculator.
    نموذج يمثل المدخلات اللازمة لحاسبة العائد الأساسية.
    Pydantic will automatically validate these conditions.
    """

    # inf وnan مرفوضين عند التحقق: قبل كده كانوا بيعدوا ويكسروا الحساب
    model_config = ConfigDict(allow_inf_nan=False)

    face_value: PositiveFloat  # Must be a positive decimal number
    yield_rate: PositiveFloat
    tenor: int = Field(gt=0)  # Must be an integer greater than zero
    tax_rate: float = Field(ge=0, le=100)  # Must be a number between 0 and 100


class PrimaryYieldResult(BaseModel):
    """
    Model representing outputs from the primary yield calculator.
    نموذج يمثل مخرجات حاسبة العائد الأساسية.
    """

    purchase_price: PositiveFloat
    gross_return: NonNegativeFloat  # Can be zero
    tax_amount: NonNegativeFloat
    net_return: float  # Net profit can be negative in rare cases
    total_payout: PositiveFloat
    real_profit_percentage: float


class SecondarySaleInput(BaseModel):
    """
    Model representing inputs for the secondary sale calculator.
    نموذج يمثل المدخلات اللازمة لحاسبة البيع الثانوي.
    """

    model_config = ConfigDict(allow_inf_nan=False)

    face_value: PositiveFloat
    original_yield: PositiveFloat
    original_tenor: int = Field(gt=0)
    holding_days: int = Field(gt=0)
    # سقف واحد لكل كمية في المنتجين: العائد الأساسي 50% في الحاسبة الأساسية،
    # والثانوي 50% هنا، والضريبة 100% في الاتنين. العائد اللي بيعدي السقف بيدي
    # ربح وهمي على شاشة البيع.
    secondary_yield: float = Field(gt=0, le=50)
    tax_rate: float = Field(ge=0, le=100)

    @field_validator("holding_days")
    def validate_holding_days(cls, value, info):
        """
        Validate that holding days is within valid range.

        Args:
            value: The holding days value
            info: Validation info containing other field values

        Returns:
            Validated holding days value

        Raises:
            ValueError: If holding days is invalid
        """
        tenor = info.data.get("original_tenor")
        if tenor is not None and (value <= 0 or value >= tenor):
            raise ValueError(
                "أيام الاحتفاظ يجب أن تكون أكبر من صفر وأقل من أجل الإذن الأصلي."
            )
        return value


class SecondarySaleResult(BaseModel):
    """
    Model representing outputs from the secondary sale calculator.
    نموذج يمثل مخرجات حاسبة البيع الثانوي.
    """

    original_purchase_price: PositiveFloat
    sale_price: PositiveFloat
    gross_profit: float  # Gross profit can be negative (loss)
    tax_amount: NonNegativeFloat
    # The two fees a sale before maturity carries: the sale commission and the
    # custody fee for the days held. No redemption fee - the buyer is paid the
    # face value at maturity, not the seller.
    sale_fee: NonNegativeFloat = 0.0
    custody_fee: NonNegativeFloat = 0.0
    # رسم الشراء اللي الإذن اتكلفه وقت ما اتشرى: بيتخصم من ربح البيع زي الدفتر.
    purchase_fee: NonNegativeFloat = 0.0
    net_profit: float
    period_yield: float
