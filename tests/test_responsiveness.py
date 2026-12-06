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
    # الكارت مرجعي ومكتوب عليه كده صريح: مش مبلغ بيتستلم
    assert "القيمة الاسمية + صافي الربح (مرجعي، ليس مبلغًا مستلمًا)" in src
    assert "يُدفع الإذن بقيمته الاسمية عند الاستحقاق" in src


# ---------- مؤشر القاعدة (بديل رسالة PostgreSQL والانتظار 3 ثواني) ----------


def _root() -> Path:
    return Path(__file__).resolve().parent.parent


def test_startup_sleep_and_old_db_message_removed():
    src = (_root() / "app.py").read_text(encoding="utf-8")
    assert "time.sleep" not in src
    assert "import time" not in src
    assert "تم تحديد PostgreSQL كقاعدة بيانات رئيسية" not in src
    assert "db_message_shown" not in src


def _status(monkeypatch, db_name, connected, postgres_uri):
    import ui.home_page as hp

    monkeypatch.setattr(hp, "get_db_manager", lambda: (object(), db_name))
    monkeypatch.setattr(hp, "_db_is_connected", lambda m, n: connected)
    if postgres_uri:
        monkeypatch.setenv("POSTGRES_URI", "postgresql://x")
    else:
        monkeypatch.delenv("POSTGRES_URI", raising=False)
    return hp.db_status()


def test_db_status_states(monkeypatch):
    assert _status(monkeypatch, "PostgreSQL", True, True) == ("ok", "PostgreSQL")
    assert _status(monkeypatch, "SQLite", True, False) == ("ok", "SQLite")
    assert _status(monkeypatch, "SQLite", True, True) == ("fallback", "SQLite")
    assert _status(monkeypatch, "PostgreSQL", False, True)[0] == "bad"


def test_db_status_never_breaks_page(monkeypatch):
    import ui.home_page as hp

    def boom():
        raise RuntimeError("no db")

    monkeypatch.setattr(hp, "get_db_manager", boom)
    assert hp.db_status()[0] == "unknown"  # لازم ما يرميش خطأ


def test_db_ping_real_sqlite(tmp_path):
    from sqlalchemy import create_engine

    import ui.home_page as hp

    class M:
        engine = create_engine(f"sqlite:///{tmp_path / 't.db'}")

    assert hp._db_is_connected.__wrapped__(M(), "SQLite") is True

    class Bad:
        class engine:
            @staticmethod
            def connect():
                raise OSError("down")

    assert hp._db_is_connected.__wrapped__(Bad(), "x") is False
