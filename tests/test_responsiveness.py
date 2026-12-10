"""اختبارات السرعة والشكل: fragments، منع البهتان، وتوحيد حقول الإدخال."""

from pathlib import Path

CSS = Path(__file__).resolve().parent.parent / "css" / "polish.css"


def _css() -> str:
    return CSS.read_text(encoding="utf-8")


def test_sections_have_fragment_versions():
    import ui.portfolio as pf
    import ui.primary_yield_calculator as pc
    import ui.secondary_sale_calculator as sc

    for mod, name in [
        (pc, "render_primary_yield_calculator"),
        (sc, "render_secondary_sale_calculator"),
        (pf, "render_portfolio"),
    ]:
        assert callable(getattr(mod, name))
        assert callable(getattr(mod, name + "_fragment"))


def test_app_uses_fragment_versions():
    src = (Path(__file__).resolve().parent.parent / "app.py").read_text(
        encoding="utf-8"
    )
    for name in [
        "render_primary_yield_calculator_fragment",
        "render_secondary_sale_calculator_fragment",
        "render_portfolio_fragment",
    ]:
        assert name in src


def test_no_dimming_rule_present():
    css = _css()
    assert '[data-stale="true"]' in css
    assert "opacity: 1 !important" in css


def test_input_unification_rules_present():
    css = _css()
    assert 'stNumberInputContainer"]' in css
    assert "border: 0 !important" in css
    assert '[data-testid="stWidgetLabel"] p' in css


def test_secondary_tenor_shows_days_label():
    src = (
        Path(__file__).resolve().parent.parent / "ui" / "secondary_sale_calculator.py"
    ).read_text(encoding="utf-8")
    assert 'format_func=lambda x: counted(x, "day")' in src


def test_rerun_here_falls_back_outside_fragment(monkeypatch):
    import ledger_auth

    calls = []

    def fake_rerun(scope="app"):
        calls.append(scope)
        if scope == "fragment":
            raise ledger_auth.st.errors.StreamlitAPIException("not in fragment")

    monkeypatch.setattr(ledger_auth.st, "rerun", fake_rerun)
    ledger_auth.rerun_here()
    assert calls == ["fragment", "app"]


def test_select_border_and_mobile_glow_rules():
    css = _css()
    assert 'div[data-baseweb="select"] > div' in css
    assert "@media (max-width: 768px)" in css
    mobile = css.split("@media (max-width: 768px)")[-1]
    assert "animation: none !important" in mobile


def test_primary_explainer_matches_code():
    src = (
        Path(__file__).resolve().parent.parent / "ui" / "primary_yield_calculator.py"
    ).read_text(encoding="utf-8")
    # الكارت العلوي بيعرض صافي المسترد بعد الضريبة (سعر الشراء + صافي الربح)،
    # مش القيمة الاسمية + صافي الربح (كان بيحسب العائد الإجمالي مرتين).
    assert "صافي المسترد بعد الضريبة" in src
    assert "أصل المبلغ + صافي الربح" not in src
    assert "يُدفع الإذن بقيمته الاسمية عند الاستحقاق" in src


def test_results_panel_shows_net_recovered_not_face_plus_net():
    """الكارت العلوي = سعر الشراء + صافي الربح، ومش القيمة الاسمية + صافي الربح."""
    from streamlit.testing.v1 import AppTest

    src = """
from treasury_core.calculations import calculate_primary_yield
from treasury_core.models import PrimaryYieldInput
from ui.primary_yield_calculator import display_primary_results

r = calculate_primary_yield(
    PrimaryYieldInput(face_value=25000, yield_rate=25.13, tenor=91, tax_rate=20)
)
display_primary_results(r, face_value=25000, yield_rate=25.13, tenor=91, tax_rate=20)
"""
    at = AppTest.from_string(src).run(timeout=30)
    assert not at.exception
    body = "".join(m.value for m in at.markdown)

    assert "صافي المسترد بعد الضريبة" in body
    # 23,526.03 سعر الشراء + 1,179.18 صافي الربح = 24,705.21
    assert "24,705.21" in body
    # القيمة الاسمية + صافي الربح = 26,179.18 كانت بتضاعف العائد الإجمالي
    assert "26,179.18" not in body
    # الكارت التحتاني لسه بيعرض القيمة الاسمية عند الاستحقاق
    assert "إجمالي المبلغ عند الاستحقاق" in body
    assert "25,000.00" in body
    # سطر الشرح: الضريبة اللي بتفضل في الحساب والقيمة الاسمية اللي بترجع
    assert "إذا تركت الضريبة" in body
    assert "294.79" in body
    # الأرقام في السطر بأرقام مجردة، من غير كلمة "جنيه"
    caption = [m.value for m in at.markdown if "إذا تركت الضريبة" in m.value][0]
    assert "جنيه" not in caption
    assert "(294.79)" in caption
    assert "(25,000.00)" in caption


def test_net_recovered_equals_purchase_plus_net_for_a_round_amount():
    """مثال المستخدم: 25,000 / 25% / 91 يوم / 20% -> صافي المسترد 24,706.64."""
    from treasury_core.calculations import calculate_primary_yield
    from treasury_core.models import PrimaryYieldInput

    r = calculate_primary_yield(
        PrimaryYieldInput(face_value=25000, yield_rate=25.0, tenor=91, tax_rate=20)
    )
    net_recovered = float(r.purchase_price) + float(r.net_return)
    assert round(net_recovered, 2) == 24706.64
    assert round(net_recovered, 2) != round(25000 + float(r.net_return), 2)
    # والضريبة اللي بتفضل في الحساب + صافي المسترد = القيمة الاسمية
    assert round(net_recovered + float(r.tax_amount), 2) == 25000.00


def test_top_padding_follows_the_measured_header_height():
    """المسافة العلوية بتتحسب من ارتفاع شريط Streamlit المقاس، مش رقم ثابت."""
    css = _css()
    assert "calc(var(--bc-hdr, 3.75rem) + 12px - 2rem)" in css
    assert "padding-top: 2.5rem" not in css


def test_header_height_script_feeds_the_css_variable():
    import utils

    js = utils._HEADER_OFFSET_JS
    assert "--bc-hdr" in js
    assert 'data-testid="stHeader"' in js
    assert "ResizeObserver" in js
    src = (Path(__file__).resolve().parent.parent / "app.py").read_text(
        encoding="utf-8"
    )
    assert "load_header_offset_script()" in src


def test_secret_lock_button_keeps_the_standard_full_width_pill():
    """زرار القفل زي 8f9c534: زرار التطبيق العادي بعرض العمود، من غير أي تخصيص."""
    root = Path(__file__).resolve().parent.parent
    styles = (root / "css" / "styles.css").read_text(encoding="utf-8")
    assert ".st-key-secret_button button" not in styles
    polish = _css()
    assert ".st-key-secret_button{" in polish.replace(" ", "")
    assert "justify-content: center" in polish


def test_caption_numbers_follow_the_current_input():
    """سطر الشرح بياخد الضريبة والقيمة الاسمية من الحساب الحالي، مش من مثال ثابت."""
    from streamlit.testing.v1 import AppTest

    src = """
from treasury_core.calculations import calculate_primary_yield
from treasury_core.models import PrimaryYieldInput
from ui.primary_yield_calculator import display_primary_results

r = calculate_primary_yield(
    PrimaryYieldInput(face_value=100000, yield_rate=22.5, tenor=182, tax_rate=15)
)
display_primary_results(r, face_value=100000, yield_rate=22.5, tenor=182, tax_rate=15)
"""
    at = AppTest.from_string(src).run(timeout=30)
    assert not at.exception
    body = "".join(m.value for m in at.markdown)

    from treasury_core.calculations import calculate_primary_yield
    from treasury_core.models import PrimaryYieldInput

    r = calculate_primary_yield(
        PrimaryYieldInput(face_value=100000, yield_rate=22.5, tenor=182, tax_rate=15)
    )
    expected_tax = f"{float(r.tax_amount):,.2f}"

    caption = [m.value for m in at.markdown if "إذا تركت الضريبة" in m.value][0]
    assert f"({expected_tax})" in caption
    assert "(100,000.00)" in caption
    # أرقام المثال التاني مش ثابتة في السطر
    assert "(294.79)" not in caption
    assert "(25,000.00)" not in caption
    # والكارت نفسه = سعر الشراء + صافي الربح، مش القيمة الاسمية + صافي الربح
    net_recovered = float(r.purchase_price) + float(r.net_return)
    assert f"{net_recovered:,.2f}" in body
    assert f"{100000 + float(r.net_return):,.2f}" not in body
