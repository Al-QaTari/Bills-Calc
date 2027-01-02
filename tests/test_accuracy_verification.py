"""
Accuracy Verification Tests for Treasury Bills Calculator
اختبارات التحقق من دقة حاسبة أذون الخزانة

كل القيم المرجعية هنا محسوبة بشكل مستقل (حساب كسري Fraction بالمعادلة
السعر = القيمة / (1 + العائد × الأيام / 365)) ومكتوبة كأرقام ثابتة، مش
مأخوذة من نتيجة الكود نفسه. التفاوت المسموح 0.01 جنيه (قرش) بس.
"""

import pytest

import constants as C
from treasury_core.calculations import analyze_secondary_sale, calculate_primary_yield
from treasury_core.models import PrimaryYieldInput, SecondarySaleInput

CENT = 0.01


def _primary(face, y, tenor, tax):
    return calculate_primary_yield(
        PrimaryYieldInput(face_value=face, yield_rate=y, tenor=tenor, tax_rate=tax)
    )


def _secondary(face, oy, ot, held, sy, tax):
    return analyze_secondary_sale(
        SecondarySaleInput(
            face_value=face,
            original_yield=oy,
            original_tenor=ot,
            holding_days=held,
            secondary_yield=sy,
            tax_rate=tax,
        )
    )


# (face, yield, tenor, tax) -> (purchase, gross, tax_amount, net)
PRIMARY_REFERENCE = {
    (100000.0, 25.0, 364, 20.0): (80043.8596, 19956.1404, 3991.2281, 15964.9123),
    (100000.0, 1.0, 91, 15.0): (99751.3050, 248.6950, 37.3043, 211.3908),
    (100000.0, 50.0, 364, 25.0): (66727.6051, 33272.3949, 8318.0987, 24954.2962),
    (50000.0, 20.0, 91, 20.0): (47625.2610, 2374.7390, 474.9478, 1899.7912),
    (200000.0, 30.0, 364, 15.0): (153943.4838, 46056.5162, 6908.4774, 39148.0388),
    (100000.0, 25.0, 182, 0.0): (88915.9562, 11084.0438, 0.0, 11084.0438),
    (100000.0, 25.0, 182, 100.0): (88915.9562, 11084.0438, 11084.0438, 0.0),
    (123456.789, 22.345, 273, 18.567): (
        105778.2448,
        17678.5442,
        3282.3753,
        14396.1689,
    ),
}


class TestPrimaryYieldAccuracy:
    """اختبارات دقة حاسبة العائد الأساسي (قيم مرجعية مستقلة)"""

    @pytest.mark.parametrize("case", list(PRIMARY_REFERENCE))
    def test_reference_values_to_the_cent(self, case):
        face, y, tenor, tax = case
        purchase, gross, tax_amount, net = PRIMARY_REFERENCE[case]
        r = _primary(face, y, tenor, tax)
        assert r.purchase_price == pytest.approx(purchase, abs=CENT)
        assert r.gross_return == pytest.approx(gross, abs=CENT)
        assert r.tax_amount == pytest.approx(tax_amount, abs=CENT)
        assert r.net_return == pytest.approx(net, abs=CENT)
        assert r.total_payout == pytest.approx(face, abs=CENT)

    def test_real_profit_percentage_reference(self):
        # 15964.9123 / 80043.8596 = 19.9452 %
        r = _primary(100000.0, 25.0, 364, 20.0)
        assert r.real_profit_percentage == pytest.approx(19.9452, abs=0.0001)

    def test_invariants_hold_across_cases(self):
        """علاقات لازم تتحقق دايماً (دي فحوص اتساق، مش قيم مرجعية)."""
        for face, y, tenor, tax in PRIMARY_REFERENCE:
            r = _primary(face, y, tenor, tax)
            assert r.purchase_price + r.gross_return == pytest.approx(face, abs=1e-6)
            assert r.net_return == pytest.approx(
                r.gross_return - r.tax_amount, abs=1e-6
            )
            assert r.total_payout == face


class TestSecondarySaleAccuracy:
    """اختبارات دقة حاسبة البيع الثانوي (قيم مرجعية مستقلة)"""

    # (held, secondary_yield, tax) -> (sale, gross, tax_amount)
    # الأصل: 100000 بعائد 25% لأجل 364 يوم، سعر الشراء 80043.8596
    #
    # الصافي مش مكتوب هنا رقمًا: البيع بقى عليه عمولة بيع وحفظ، فالرقم المرجعي
    # القديم كان بيوصف قاعدة اتغيّرت. الصافي بيتحسب تحت من الإجمالي والضريبة
    # مطروحًا منهم الرسوم بنسب البنك المكتوبة في constants.py - عشان اللي
    # بيقرأ الاختبار يقدر يشوف الحساب بنفسه بدل ما يثق في رقم.
    CASES = {
        (180, 20.0, 20.0): (90841.2145, 10797.3549, 2159.4710),
        (180, 50.0, 20.0): (79868.7090, -175.1507, 0.0),
        # الحالة (180، 60%) اتشالت 2027-01-02: سقف العائد الثانوي بقى 50%
        # (treasury_core/models.py)، فـ60% مش قيمة ممكنة في المنتج. الخسارة
        # لسه مغطّاة بالحالة (180، 50%) اللي فوق.
        (180, 20.0, 0.0): (90841.2145, 10797.3549, 0.0),
        (1, 15.0, 20.0): (87018.7150, 6974.8553, 1394.9711),
        (363, 25.0, 20.0): (99931.5537, 19887.6941, 3977.5388),
        (180, 1.0, 20.0): (99498.4189, 19454.5593, 3890.9119),
        (180, 25.0, 20.0): (88807.7859, 8763.9262, 1752.7852),
    }

    # نسب البنك كما هي في constants.py، مكتوبة هنا بالاسم عشان الحساب يبان.
    SALE_RATE = C.SALE_FEE_RATE
    SALE_MIN = C.SALE_FEE_MIN
    SALE_MAX = C.SALE_FEE_MAX
    CUSTODY_ANNUAL = C.CUSTODY_ANNUAL_RATE
    FACE = 100000.0

    @classmethod
    def _fees(cls, held):
        """عمولة البيع + الحفظ + رسم الشراء، بنفس تقريب الحاسبة (قرش).

        رسم الشراء اتضاف 2027-01-02: الإذن اتكلفه وقت ما اتشرى، والدفتر والـAPI
        بيخصموه من ربح البيع، فالكارت لازم يخصمه كمان وإلا بيدي ربح أعلى من
        المحفظة بنفس الرسم.
        """
        sale = min(max(cls.FACE * cls.SALE_RATE, cls.SALE_MIN), cls.SALE_MAX)
        custody = cls.FACE * cls.CUSTODY_ANNUAL * held / C.DAYS_IN_YEAR
        purchase = min(cls.FACE * C.LEDGER_PURCHASE_FEE_RATE, C.LEDGER_PURCHASE_FEE_CAP)
        return round(sale, 2) + round(custody, 2) + round(purchase, 2)

    @pytest.mark.parametrize("case", list(CASES))
    def test_reference_values_to_the_cent(self, case):
        held, sy, tax = case
        sale, gross, tax_amount = self.CASES[case]
        r = _secondary(100000.0, 25.0, 364, held, sy, tax)
        assert r.original_purchase_price == pytest.approx(80043.8596, abs=CENT)
        assert r.sale_price == pytest.approx(sale, abs=CENT)
        assert r.gross_profit == pytest.approx(gross, abs=CENT)
        assert r.tax_amount == pytest.approx(tax_amount, abs=CENT)
        # الصافي = الإجمالي − الضريبة − (عمولة البيع + الحفظ)
        expected_net = gross - tax_amount - self._fees(held)
        assert r.net_profit == pytest.approx(expected_net, abs=CENT)

    @pytest.mark.parametrize("case", list(CASES))
    def test_period_yield_is_a_period_return_not_annualised(self, case):
        """عائد الفترة = صافي الربح ÷ سعر الشراء × 100 (من غير تحويل لسنوي)."""
        held, sy, tax = case
        _, gross, tax_amount = self.CASES[case]
        net = gross - tax_amount - self._fees(held)
        expected = net / 80043.8596 * 100
        r = _secondary(100000.0, 25.0, 364, held, sy, tax)
        assert r.period_yield == pytest.approx(expected, abs=0.0001)

    def test_secondary_with_non_default_basis_values(self):
        """حالة مرجعية بقيم مش مستديرة: 1 مليون، 26.165%، 357 يوم، محتفظ 100، ثانوي 25%."""
        r = _secondary(1_000_000.0, 26.165, 357, 100, 25.0, 20.0)
        assert r.original_purchase_price == pytest.approx(796232.0988, abs=CENT)
        assert r.sale_price == pytest.approx(850320.3262, abs=CENT)
        assert r.gross_profit == pytest.approx(54088.2273, abs=CENT)
        assert r.tax_amount == pytest.approx(10817.6455, abs=CENT)
        # الرسوم على المليون: عمولة بيع 25.00 (0.0025% بسقف 1000) + حفظ
        # 1,000,000 × 0.02% × 100/365 = 54.79
        fees = (
            round(1_000_000 * C.SALE_FEE_RATE, 2)
            + round(1_000_000 * C.CUSTODY_ANNUAL_RATE * 100 / C.DAYS_IN_YEAR, 2)
            # رسم الشراء على المليون: 1,000,000 × 0.025% = 250.00 (تحت سقف 1000)
            + round(1_000_000 * C.LEDGER_PURCHASE_FEE_RATE, 2)
        )
        assert r.net_profit == pytest.approx(43270.5819 - fees, abs=CENT)

    def test_loss_has_no_tax(self):
        r = _secondary(100000.0, 25.0, 364, 180, 50.0, 20.0)
        assert r.tax_amount == 0
        # الخسارة مفيش عليها ضريبة، لكن عمولة البيع والحفظ بتتخصم برضه.
        assert r.net_profit == pytest.approx(r.gross_profit - self._fees(180), abs=CENT)
        assert r.net_profit < 0

    def test_zero_tax_rate_means_net_equals_gross_less_the_fees(self):
        r = _secondary(100000.0, 25.0, 364, 180, 20.0, 0.0)
        assert r.tax_amount == 0
        assert r.net_profit == pytest.approx(r.gross_profit - self._fees(180), abs=CENT)


class TestMathematicalConsistency:
    """اتساق بين الحاسبتين (فحوص invariants، مش قيم مرجعية)"""

    def test_secondary_at_same_yield_keeps_original_purchase_price(self):
        primary = _primary(100000.0, 25.0, 364, 20.0)
        secondary = _secondary(100000.0, 25.0, 364, 180, 25.0, 20.0)
        assert secondary.original_purchase_price == pytest.approx(
            primary.purchase_price, abs=1e-9
        )
        # والقيمة المرجعية المستقلة نفسها
        assert primary.purchase_price == pytest.approx(80043.8596, abs=CENT)

    def test_holding_whole_tenor_is_rejected(self):
        # الاحتفاظ لحد آخر يوم مش بيع ثانوي: لازم أقل من الأجل
        with pytest.raises(ValueError):
            _secondary(100000.0, 25.0, 364, 364, 25.0, 20.0)
