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
    # لوحة النتائج زي 8f9c534 بالظبط، والكارت العلوي اسمه «أصل المبلغ + صافي الربح»
    assert "أصل المبلغ + صافي الربح" in src
    assert "يُدفع الإذن بقيمته الاسمية عند الاستحقاق" in src


def test_results_panel_matches_the_original_two_cards():
    """اللوحة زي 8f9c534: كارت مرجعي 26,179.18 وكارت 25,000.00 باسم إجمالي المبلغ عند الاستحقاق."""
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

    assert "أصل المبلغ + صافي الربح" in body
    assert "26,179.18" in body
    assert "إجمالي المبلغ عند الاستحقاق" in body
    assert "25,000.00" in body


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


def test_secret_lock_button_keeps_a_44px_tap_target():
    """القفل مش أصغر من 8f9c534: هدف لمس 44px وحجم الرمز 19.2px."""
    css = (Path(__file__).resolve().parent.parent / "css" / "styles.css").read_text(
        encoding="utf-8"
    )
    block = css.split(".st-key-secret_button button {", 1)[1].split("}", 1)[0]
    assert "min-height: 44px" in block
    assert "min-width: 44px" in block
    assert "font-size: 1.2rem" in block
    assert "width: 46px" not in block
