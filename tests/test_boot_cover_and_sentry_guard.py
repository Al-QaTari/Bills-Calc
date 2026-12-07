"""Static checks: boot cover slot, hard cap, and the Sentry guard in app.py."""

import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _src(name: str) -> str:
    return (ROOT / name).read_text(encoding="utf-8")


def test_boot_cover_always_reserves_its_slot():
    # بدون خانة ثابتة الصفحة بتنط لتحت لما الزرار يعمل rerun
    src = _src("utils.py")
    body = src.split("def render_boot_cover", 1)[1].split("def load_auto_dismiss", 1)[0]
    assert body.index("st.empty()") < body.index("_boot_cover_done")


def test_boot_cover_has_css_and_js_hard_cap():
    src = _src("utils.py")
    assert "bcBootCap" in src
    assert "10000" in src


def test_sentry_init_cannot_take_the_app_down():
    src = _src("app.py")
    assert "def _init_sentry" in src
    body = src.split("def _init_sentry", 1)[1].split("\ndef ", 1)[0]
    # المسح التلقائي مقفول: هو اللي كان بيرمي ImportError من جوه init على Cloud
    assert "auto_enabling_integrations=False" in body
    assert "SqlalchemyIntegration" in body and "RedisIntegration" in body
    assert "except Exception" in body
    # اللوج لازم يطبع نص الخطأ مش نوعه بس، عشان أي فشل جاي يتقال سببه
    assert "type(e).__name__, e" in body


def test_auction_heading_icon_is_colored_inline_svg():
    src = _src("ui/home_page.py")
    assert "<svg" in src and "#ef4444" in src
    assert 'stroke="currentColor"' not in src


def test_auction_heading_is_wrapped_in_a_thin_frame():
    """الشكل زي الأصل بالظبط، وبس اتحدد بإطار رفيع."""
    src = _src("ui/home_page.py")
    assert 'class="auction-day-heading auction-day-heading--framed"' in src
    assert "auction-day-emoji" in src
    css = _src("css/styles.css")
    assert ".auction-day-heading--framed" in css


def test_alert_summary_line_reports_each_outcome(monkeypatch):
    import update_data

    class NoChanges:
        def check_yield_changes(self, threshold_percent=0.5):
            return []

    monkeypatch.setenv("ALERTS_ENABLED", "true")
    monkeypatch.setenv("ALERTS_THRESHOLD", "0.5")
    update_data._check_and_send_telegram_alerts_blocking(NoChanges())
    assert "0.5" in update_data.ALERT_SUMMARY

    monkeypatch.setenv("ALERTS_ENABLED", "false")
    update_data._check_and_send_telegram_alerts_blocking(NoChanges())
    assert "معطلة" in update_data.ALERT_SUMMARY


def test_alert_summary_is_printed_to_stdout():
    src = open("update_data.py", encoding="utf-8").read()
    assert 'print(f"📬 التنبيهات: {ALERT_SUMMARY}")' in src


def test_press_spinner_only_on_the_two_update_buttons():
    src = (ROOT / "utils.py").read_text(encoding="utf-8")
    assert ".st-key-update_button_real button, .st-key-admin_update_run button" in src
    assert "e.target.closest('button')" not in src.split("bcPressSpin")[1][:900]


def test_update_status_lives_in_a_fixed_hidden_slot_and_banner_is_gone():
    home = (ROOT / "ui" / "home_page.py").read_text(encoding="utf-8")
    css = (ROOT / "css" / "polish.css").read_text(encoding="utf-8")
    admin = (ROOT / "secret_admin_panel.py").read_text(encoding="utf-8")
    assert 'st.container(key="update_status_slot")' in home
    assert ".st-key-update_status_slot" in css
    assert "تشغيل اسكريبت التحديث لجلب أحدث البيانات" not in admin


def test_boot_cover_slot_stays_occupied_after_the_first_run():
    """بعد أول تشغيل الخانة بتفضل محجوزة بعنصر ارتفاعه صفر.

    لو رجعت st.empty() فاضية، قاعدة الإخفاء في polish.css بتشيلها، والفجوة اللي
    قبل كارت البطل بتختفي، فالكارت بيطلع 16px لفوق ويدخل تحت شريط Streamlit بعد
    أي rerun كامل (فتح اللوحة السرية، تسجيل الدخول للمحفظة، حفظ أذن...).
    """
    src = _src("utils.py")
    body = src.split("def render_boot_cover", 1)[1].split("def load_auto_dismiss", 1)[0]
    done_branch = body.split('if st.session_state.get("_boot_cover_done"):', 1)[1]
    before_return = done_branch.split("return", 1)[0]
    assert "slot.markdown(" in before_return
    assert "bc-boot-hold" in before_return
