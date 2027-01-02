from datetime import date

import pytest
from pydantic import ValidationError

# إصلاح مسار الاستيراد
from treasury_core.calculations import analyze_secondary_sale, calculate_primary_yield
from treasury_core.models import PrimaryYieldInput, SecondarySaleInput

# -------------------------------
# 📌 اختبارات العائد الأساسي
# -------------------------------


class TestPrimaryYield:
    """مجموعة اختبارات حاسبة العائد الأساسي"""

    @pytest.fixture
    def valid_input(self):
        return {
            "face_value": 100_000.0,
            "yield_rate": 25.0,
            "tenor": 364,
            "tax_rate": 20.0,
        }

    def test_reference_values_to_the_cent(self, valid_input):
        """🧪 قيم مرجعية محسوبة بشكل مستقل (Fraction)، تفاوت قرش واحد"""
        r = calculate_primary_yield(PrimaryYieldInput(**valid_input))
        assert r.purchase_price == pytest.approx(80043.8596, abs=0.01)
        assert r.gross_return == pytest.approx(19956.1404, abs=0.01)
        assert r.tax_amount == pytest.approx(3991.2281, abs=0.01)
        assert r.net_return == pytest.approx(15964.9123, abs=0.01)

    def test_logic_is_self_consistent(self, valid_input):
        """🧪 يتحقق من صحة الترابط الداخلي لنتائج حاسبة العائد الأساسي"""
        inputs = PrimaryYieldInput(**valid_input)
        results = calculate_primary_yield(inputs)

        # اختبار العلاقات الرياضية الأساسية
        assert results.purchase_price + results.gross_return == pytest.approx(
            valid_input["face_value"]
        )
        assert results.net_return == pytest.approx(
            results.gross_return - results.tax_amount
        )
        assert results.tax_amount == pytest.approx(
            results.gross_return * (valid_input["tax_rate"] / 100)
        )
        assert results.total_payout == pytest.approx(valid_input["face_value"])

    def test_edge_cases(self):
        """🧪 يتحقق من الحالات الحدية والقيم الصغيرة"""
        test_cases = [
            {"face_value": 1.0, "yield_rate": 0.1, "tenor": 1, "tax_rate": 0.0},
            {
                "face_value": 1_000_000.0,
                "yield_rate": 30.0,
                "tenor": 365,
                "tax_rate": 25.0,
            },
            {"face_value": 5000.0, "yield_rate": 15.0, "tenor": 91, "tax_rate": 10.0},
        ]

        expected = [  # (purchase, net) محسوبة بشكل مستقل
            (0.999997, 0.000003),
            (769230.7692, 173076.9231),
            (4819.7544, 162.2210),
        ]
        for case, (price, net) in zip(test_cases, expected, strict=False):
            inputs = PrimaryYieldInput(**case)
            results = calculate_primary_yield(inputs)
            assert results.purchase_price == pytest.approx(price, abs=0.01)
            assert results.net_return == pytest.approx(net, abs=0.01)
            assert results.total_payout == inputs.face_value

    def test_invalid_input(self):
        """🧪 يتحقق من رفض المدخلات غير الصالحة"""
        invalid_inputs = [
            {
                "face_value": 0,
                "yield_rate": 25.0,
                "tenor": 364,
                "tax_rate": 20.0,
            },  # قيمة اسمية صفر
            {
                "face_value": 100_000,
                "yield_rate": 0,
                "tenor": 364,
                "tax_rate": 20.0,
            },  # عائد صفر
            {
                "face_value": 100_000,
                "yield_rate": 25.0,
                "tenor": 0,
                "tax_rate": 20.0,
            },  # مدة صفر
            {
                "face_value": 100_000,
                "yield_rate": 25.0,
                "tenor": 364,
                "tax_rate": -5.0,
            },  # ضريبة سالبة
            {
                "face_value": 100_000,
                "yield_rate": 25.0,
                "tenor": 364,
                "tax_rate": 150.0,
            },  # ضريبة > 100
        ]

        for kwargs in invalid_inputs:
            with pytest.raises(ValidationError):
                PrimaryYieldInput(**kwargs)

    def test_precision_calculation(self, valid_input):
        """🧪 يتحقق من دقة الحسابات باستخدام قيم عشرية"""
        inputs = PrimaryYieldInput(**valid_input)
        results1 = calculate_primary_yield(inputs)

        # تغيير طفيف في المدخلات
        valid_input["yield_rate"] = 25.01
        results2 = calculate_primary_yield(PrimaryYieldInput(**valid_input))

        # التأكد من أن النتائج مختلفة
        assert results1.purchase_price != results2.purchase_price


# -------------------------------
# 📌 اختبارات البيع الثانوي
# -------------------------------


class TestSecondarySale:
    """مجموعة اختبارات حاسبة البيع الثانوي"""

    def test_mohamed_video_example(self):
        """🎥 مثال محمد في فيديو ١٩ ديسمبر: ١٠٠٬٠٠٠ / ٩١ يومًا / ٢٥٫٢٤٪، بيع بعد ٤٠ يومًا.

        الفيديو بيحسب ضريبة المشتري على أيامه (٥١ يومًا) ويطرحها من ضريبة
        الأجل كامل، والباقي ضريبة البائع. الدالة هنا بتحسب ضريبة على الربح
        المحقق، والاتنين نفس الحاجة: ضريبة الأجل كامل ناقص ضريبة المشتري =
        الضريبة على الفرق. الاختبار بيثبّت أرقامه هو، مش أرقامي.
        """
        inputs = SecondarySaleInput(
            face_value=100_000,
            original_yield=25.24,
            original_tenor=91,
            holding_days=40,
            secondary_yield=25.24,
            tax_rate=20,
        )
        results = analyze_secondary_sale(inputs)

        # المخصوم منه عند الشراء: ٩٤٬٠٧٩ في الفيديو (تقريب العامل لخمس خانات).
        assert results.original_purchase_price == pytest.approx(94079.83, abs=0.01)
        # سعر البيع لـ٥١ يومًا الباقية: ٩٦٬٥٩٣.
        assert results.sale_price == pytest.approx(96593.45, abs=0.01)
        assert results.gross_profit == pytest.approx(2513.63, abs=0.01)
        assert results.tax_amount == pytest.approx(502.73, abs=0.01)
        # العمولتان: عمولة البيع ٠٫٠٠٢٥٪ (فالـ١٠٠٬٠٠٠ بتطلع ٢٫٥)،
        # ورسوم الحفظ ٠٫٠٢٪ سنويًا على ٤٠ يومًا = ٢٫١٩. مفيش رسم استحقاق.
        assert results.sale_fee == pytest.approx(2.50, abs=0.01)
        assert results.custody_fee == pytest.approx(2.19, abs=0.01)
        # الصافي بعد الضريبة والعمولتين، واللي بيوصل حسابه.
        # الصافي ناقص رسم الشراء ٢٫٥ جنيه على ١٠٠٬٠٠٠ اسمية (٠٫٠٠٢٥٪): ٢٠٠٦٫٢١ − ٢٫٥.
        assert results.net_profit == pytest.approx(2003.71, abs=0.01)
        assert (
            results.sale_price
            - results.tax_amount
            - results.sale_fee
            - results.custody_fee
            == pytest.approx(96086.04, abs=0.01)
        )

        # ونفس القاعدة بصياغته: ضريبة الأجل كامل ناقص ضريبة المشتري.
        full_term_tax = (100_000 - results.original_purchase_price) * 0.20
        buyer_tax = (100_000 - results.sale_price) * 0.20
        assert full_term_tax - buyer_tax == pytest.approx(results.tax_amount, abs=1e-9)

    @pytest.fixture
    def valid_input(self):
        return {
            "face_value": 100_000,
            "original_yield": 25.0,
            "original_tenor": 364,
            "holding_days": 90,
            "secondary_yield": 23.0,
            "tax_rate": 20.0,
        }

    def test_profit_scenario(self, valid_input):
        """🧪 يتحقق من الحسابات في حالة تحقيق ربح"""
        inputs = SecondarySaleInput(**valid_input)
        results = analyze_secondary_sale(inputs)

        assert results.sale_price == pytest.approx(85276.3890, abs=0.01)
        assert results.gross_profit == pytest.approx(5232.5293, abs=0.01)
        assert results.tax_amount == pytest.approx(1046.5059, abs=0.01)
        assert results.sale_fee == pytest.approx(2.50, abs=0.01)
        assert results.custody_fee == pytest.approx(4.93, abs=0.01)
        assert results.net_profit == pytest.approx(4176.0934, abs=0.01)
        assert results.net_profit == pytest.approx(
            results.gross_profit
            - results.tax_amount
            - results.sale_fee
            - results.custody_fee
            - results.purchase_fee
        )

    def test_loss_scenario(self):
        """🧪 يتحقق من الحسابات في حالة الخسارة"""
        inputs = SecondarySaleInput(
            face_value=100_000,
            original_yield=25.0,
            original_tenor=364,
            holding_days=90,
            secondary_yield=35.0,
            tax_rate=20.0,
        )
        results = analyze_secondary_sale(inputs)

        assert results.sale_price == pytest.approx(79192.8835, abs=0.01)
        assert results.gross_profit == pytest.approx(-850.9762, abs=0.01)
        assert results.tax_amount == 0
        # الضريبة صفر، لكن العمولتين لسه بتتخصم: الصافي = الإجمالي − العمولتين.
        assert results.net_profit == pytest.approx(-860.9062, abs=0.01)
        assert results.net_profit == pytest.approx(
            results.gross_profit
            - results.sale_fee
            - results.custody_fee
            - results.purchase_fee
        )

    def test_sale_fee_rate_and_ceiling(self):
        """🧪 عمولة البيع: ٢٫٥ في المية ألف (٠٫٠٠٢٥٪) بحد أقصى ١٠٠٠، ومفيش حد أدنى."""
        small = analyze_secondary_sale(
            SecondarySaleInput(
                face_value=50_000,
                original_yield=25.0,
                original_tenor=364,
                holding_days=90,
                secondary_yield=23.0,
                tax_rate=20.0,
            )
        )
        # ٥٠٬٠٠٠ × ٠٫٠٠٢٥٪ = ١٫٢٥، ومفيش حد أدنى يرفعها.
        assert small.sale_fee == pytest.approx(1.25, abs=0.01)

        big = analyze_secondary_sale(
            SecondarySaleInput(
                face_value=50_000_000,
                original_yield=25.0,
                original_tenor=364,
                holding_days=90,
                secondary_yield=23.0,
                tax_rate=20.0,
            )
        )
        # ٥٠٬٠٠٠٬٠٠٠ × ٠٫٠٠٢٥٪ = ١٬٢٥٠، والحد الأقصى ١٬٠٠٠.
        assert big.sale_fee == pytest.approx(1000.00, abs=0.01)

    def test_the_sale_commission_comes_from_the_settings(self):
        """🧪 عمولة البيع والحد الأدنى والأقصى ونسبة الحفظ من الإعدادات، مش من الكود."""
        from decimal import Decimal

        from treasury_core.calculations import SaleFeeSettings

        inputs = SecondarySaleInput(
            face_value=100_000,
            original_yield=25.24,
            original_tenor=91,
            holding_days=40,
            secondary_yield=25.24,
            tax_rate=20,
        )
        custom = SaleFeeSettings(
            sale_rate=Decimal("0.001"),
            sale_min=Decimal("200"),
            sale_max=Decimal("500"),
            custody_annual_rate=Decimal("0.001"),
        )
        results = analyze_secondary_sale(inputs, custom)
        # 100,000 × ٠٫١٪ = ١٠٠، والحد الأدنى في الإعدادات ٢٠٠ فبيغلب.
        assert results.sale_fee == pytest.approx(200.00, abs=0.01)
        # الحفظ بنسبة الإعدادات: ١٠٠٬٠٠٠ × ٠٫١٪ × ٤٠ ÷ ٣٦٥.
        assert results.custody_fee == pytest.approx(
            100_000 * 0.001 * 40 / 365, abs=0.01
        )

        capped = analyze_secondary_sale(
            inputs,
            SaleFeeSettings(
                sale_rate=Decimal("0.01"),
                sale_min=Decimal("200"),
                sale_max=Decimal("500"),
                custody_annual_rate=Decimal("0.001"),
            ),
        )
        # 100,000 × ١٪ = ١٬٠٠٠، والحد الأقصى في الإعدادات ٥٠٠ فبيغلب.
        assert capped.sale_fee == pytest.approx(500.00, abs=0.01)

    def test_no_redemption_fee_on_a_sale(self, valid_input):
        """🧪 البيع مبيتحملش رسم استحقاق: العمولتان بس، والحفظ على أيام الاحتفاظ."""
        results = analyze_secondary_sale(SecondarySaleInput(**valid_input))
        # رسوم الحفظ على ٩٠ يومًا محتفظ بها، مش على الأجل كله (٣٦٤).
        expected_custody = 100_000 * 0.0002 * 90 / 365
        assert results.custody_fee == pytest.approx(expected_custody, abs=0.01)
        # الصافي = الإجمالي − الضريبة − عمولة البيع − رسوم الحفظ. مفيش رسم
        # استحقاق، ولو اتخصم كان الصافي قلّ بـ١٠٠ جنيه إضافية.
        assert results.net_profit == pytest.approx(
            results.gross_profit
            - results.tax_amount
            - results.sale_fee
            - results.custody_fee
            - results.purchase_fee,
            abs=0.01,
        )

    def test_invalid_holding_days(self, valid_input):
        """🧪 يتحقق من رفض أيام الاحتفاظ غير المنطقية"""
        invalid_days = [0, 364, 400, -10]

        for days in invalid_days:
            with pytest.raises(ValidationError, match="holding_days"):
                SecondarySaleInput(**{**valid_input, "holding_days": days})

    def test_edge_cases(self):
        """🧪 يتحقق من الحالات الحدية للبيع الثانوي"""
        test_cases = [
            {"holding_days": 1, "secondary_yield": 1.0},  # بيع مبكر جدًا
            {"holding_days": 363, "secondary_yield": 25.0},  # بيع قبل يوم واحد
            {"holding_days": 180, "secondary_yield": 0.1},  # عائد ثانوي منخفض
            {"holding_days": 180, "secondary_yield": 50.0},  # عائد ثانوي مرتفع
        ]

        base_input = {
            "face_value": 100_000,
            "original_yield": 25.0,
            "original_tenor": 364,
            "tax_rate": 20.0,
        }

        # اتغيرت 2027-01-02: رسم الشراء بقى داخل في الصافي، فعائد الفترة قلّ.
        expected_period_yield = [18.9547, 19.8457, 19.8763, -0.2374]
        for case, expected in zip(test_cases, expected_period_yield, strict=False):
            inputs = SecondarySaleInput(**{**base_input, **case})
            results = analyze_secondary_sale(inputs)
            assert results.period_yield == pytest.approx(expected, abs=0.0001)

    def test_tax_calculation(self, valid_input):
        """🧪 يتحقق من صحة حساب الضريبة في مختلف السيناريوهات"""
        # حالة بدون ضريبة (خسارة)
        inputs = SecondarySaleInput(**{**valid_input, "secondary_yield": 35.0})
        results = analyze_secondary_sale(inputs)
        assert results.tax_amount == 0

        # حالة بضريبة صفرية
        inputs = SecondarySaleInput(**{**valid_input, "tax_rate": 0.0})
        results = analyze_secondary_sale(inputs)
        assert results.tax_amount == 0
        assert results.net_profit == pytest.approx(
            results.gross_profit
            - results.sale_fee
            - results.custody_fee
            - results.purchase_fee
        )

        # حالة بضريبة كاملة
        inputs = SecondarySaleInput(**{**valid_input, "tax_rate": 100.0})
        results = analyze_secondary_sale(inputs)
        assert results.tax_amount == pytest.approx(results.gross_profit)
        # الضريبة واخدة الربح كله، والعمولتان لسه بتتخصم فالصافي سالب.
        assert results.net_profit == pytest.approx(
            -(results.sale_fee + results.custody_fee + results.purchase_fee), abs=0.01
        )


class TestArabicPlurals:
    """٣١: صيغ المعدود في العدّاد الحي وفي نصوص الاستحقاق."""

    def test_days_in_the_live_countdown(self):
        import ledger

        day = 86_400_000
        assert "يوم واحد" in ledger.countdown_text(day)
        assert "يومان" in ledger.countdown_text(2 * day)
        assert "٥ أيام" in ledger.countdown_text(5 * day).replace("5", "٥")
        assert "11 يومًا" in ledger.countdown_text(11 * day)

    def test_days_in_alert_text(self):
        import ledger

        assert ledger._counted_days(1) == "يوم واحد"
        assert ledger._counted_days(2) == "يومان"
        assert ledger._counted_days(3) == "3 أيام"
        assert ledger._counted_days(10) == "10 أيام"
        assert ledger._counted_days(11) == "11 يومًا"
        # ١٠٣ = مئة وثلاثة، والمعدود بيتبع الجزء الأخير: «١٠٣ أيام» هي الصح.
        assert ledger._counted_days(103) == "103 أيام"
        assert ledger._counted_days(100) == "100 يوم"
        assert ledger._counted_days(101) == "101 يوم"
        assert ledger._counted_days(102) == "102 يومان"
        assert ledger._counted_days(111) == "111 يومًا"

    def test_the_shared_counter_agrees(self):
        # utils imports streamlit, which this box does not have, so the shared
        # counter is checked by reading its rule instead: the same 3-10 / 11+
        # split the ledger now uses.
        source = open("utils.py", encoding="utf-8").read()
        # نفس القاعدة على آخر خانتين، مش على الرقم كله.
        assert "rest = n % 100" in source
        assert "elif 3 <= rest <= 10:" in source


class TestFeeSettingsOneSource:
    """٢٢: الموقع والتطبيق بيقروا نفس صف bill_fee_settings."""

    def test_the_estimate_follows_the_settings_row(self):
        import ledger

        class Store:
            def fee_settings_for(self, _on_date):
                return {
                    "purchase_rate": 0.00003,
                    "redemption_rate": 0.002,
                    "custody_annual_rate": 0.0004,
                    "purchase_cap": 500,
                    "redemption_cap": 500,
                }

        settings = ledger.read_fee_settings(date(2026, 12, 20), Store())
        fees = ledger.fee_estimates(1_000_000, 91, settings)
        # ١٬٠٠٠٬٠٠٠ × ٠٫٠٠٣٪ = ٣٠٠، والحد الأقصى في الإعدادات ٥٠٠ فمش بيقص.
        assert fees["purchase"] == 30.0
        # الاستحقاق ٢ في الألف = ٢٬٠٠٠، والحد الأقصى ٥٠٠ فبيقص.
        assert fees["redemption"] == 500.0
        # الحفظ ٠٫٠٤٪ سنويًا على ٩١ يومًا.
        assert fees["custody"] == round(1_000_000 * 0.0004 * 91 / 365, 2)

    def test_without_a_settings_row_the_constants_still_answer(self):
        import ledger

        class Empty:
            def fee_settings_for(self, _on_date):
                return dict(ledger.FEE_SETTINGS_FALLBACK)

        settings = ledger.read_fee_settings(date(2026, 12, 20), Empty())
        fees = ledger.fee_estimates(1_000_000, 91, settings)
        # نفس الرقم اللي التطبيق بيطلعه من الثوابت: ٢٥٫٠٠ على مليون.
        assert fees["purchase"] == 25.0
