"""اختبارات الإصلاحات الأخيرة: التحديث في الخلفية، خطأ fragment، الوضع الغامق، السرعة، والـ workflows."""

import asyncio
import os
import re
import threading
import time

import pandas as pd
import pytest

import update_runner

ROOT = os.path.join(os.path.dirname(__file__), "..")


def _read(*parts):
    with open(os.path.join(ROOT, *parts), encoding="utf-8") as f:
        return f.read()


def _wait_done(timeout=15):
    end = time.time() + timeout
    while time.time() < end and update_runner.is_running():
        time.sleep(0.05)
    return update_runner.get_state()


@pytest.fixture(autouse=True)
def _clean_runner():
    _wait_done()
    update_runner._reset_for_tests()
    yield
    _wait_done()
    update_runner._reset_for_tests()


def _script(tmp_path, body):
    p = tmp_path / "fake_update.py"
    p.write_text(body, encoding="utf-8")
    return str(p)


# ---------- التحديث في الخلفية (البنود 1 و5) ----------


def test_runner_start_returns_immediately_and_reports_success(tmp_path):
    script = _script(tmp_path, "import time; time.sleep(0.6); print('done')")
    t0 = time.time()
    assert update_runner.start(True, script=script) is True
    assert time.time() - t0 < 0.4  # مش بيستنى العملية
    assert update_runner.is_running()
    state = _wait_done()
    assert state["status"] == "success" and "done" in state["stdout"]


def test_runner_is_single_flight(tmp_path):
    script = _script(tmp_path, "import time; time.sleep(0.8)")
    assert update_runner.start(True, script=script) is True
    assert update_runner.start(True, script=script) is False  # مفيش تشغيل تاني
    first_run = update_runner.get_state()["run_id"]
    _wait_done()
    assert update_runner.start(True, script=script) is True
    assert update_runner.get_state()["run_id"] == first_run + 1
    _wait_done()


def test_runner_failure_keeps_stderr(tmp_path):
    script = _script(tmp_path, "import sys; sys.stderr.write('boom'); sys.exit(3)")
    update_runner.start(True, script=script)
    state = _wait_done()
    assert state["status"] == "failed" and state["returncode"] == 3
    assert "boom" in state["stderr"]


def test_runner_timeout_kills_process(tmp_path):
    script = _script(tmp_path, "import time; time.sleep(30)")
    update_runner.start(True, script=script, timeout=0.5)
    state = _wait_done(10)
    assert state["status"] == "timeout"


def test_runner_popen_error_never_leaves_state_running():
    def bad_popen(*a, **k):
        raise OSError("no such file")

    update_runner.start(True, popen=bad_popen)
    state = _wait_done()
    assert state["status"] == "failed" and "no such file" in state["stderr"]


def test_runner_passes_force_flag_and_kind(tmp_path):
    seen = {}

    class P:
        returncode = 0

        def communicate(self, timeout=None):
            return "", ""

    def fake_popen(cmd, **k):
        seen["cmd"] = cmd
        return P()

    update_runner.start(True, kind="full", popen=fake_popen)
    state = _wait_done()
    assert "--force-refresh" in seen["cmd"] and state["kind"] == "full"
    update_runner._reset_for_tests()
    update_runner.start(False, popen=fake_popen)
    _wait_done()
    assert "--force-refresh" not in seen["cmd"]


def test_runner_threads_do_not_block_caller_thread(tmp_path):
    script = _script(tmp_path, "import time; time.sleep(0.5)")
    update_runner.start(True, script=script)
    names = [t.name for t in threading.enumerate()]
    assert "update-runner" in names
    _wait_done()


def test_home_page_update_is_non_blocking_source_check():
    src = _read("ui", "home_page.py")
    assert "subprocess" not in src and "time.sleep" not in src
    # السريع بقى قراءة من القاعدة في thread (من غير سكريبت)، والشامل لسه في update_runner.start
    assert "update_runner.start_db_refresh(" in src
    assert "run_every=2" in src  # متابعة الحالة من غير ما الصفحة تقف


def test_home_update_data_async_uses_runner(monkeypatch):
    from ui import home_page

    calls = []
    monkeypatch.setattr(update_runner, "start", lambda **k: calls.append(k) or True)
    monkeypatch.setattr(
        update_runner, "start_db_refresh", lambda fn, **k: calls.append("db") or True
    )
    monkeypatch.setattr(home_page.container, "get", lambda _t: object())
    assert home_page.update_data_async(force_refresh=True, is_force_update=False)
    # السريع: قراءة من القاعدة بس، مش سكريبت
    assert calls == ["db"]
    home_page.update_data_async(force_refresh=True, is_force_update=True)
    assert calls[-1] == {"force_refresh": True, "kind": "full"}


@pytest.mark.parametrize(
    "state,level,needle",
    [
        (
            {"status": "success", "kind": "full", "result": "new_data"},
            "success",
            "التحديث الشامل بنجاح",
        ),
        (
            {"status": "success", "kind": "full", "result": "no_new_data"},
            "success",
            "لا يوجد عطاء جديد",
        ),
        (
            {
                "status": "success",
                "kind": "quick",
                "result": "db_newer",
                "detail": {"latest_session": "04/12/2026"},
            },
            "success",
            "بيانات أحدث",
        ),
        (
            {
                "status": "success",
                "kind": "quick",
                "result": "db_same",
                "detail": {"latest_session": "03/12/2026"},
            },
            "success",
            "لا توجد بيانات أحدث",
        ),
        ({"status": "timeout", "kind": "full"}, "error", "انتهت مهلة"),
        (
            {"status": "failed", "kind": "full", "stderr": "x1"},
            "error",
            "لم يكتمل التحديث",
        ),
        (
            {"status": "failed", "kind": "full", "stderr": ""},
            "error",
            "لم يكتمل التحديث",
        ),
        (
            {"status": "failed", "kind": "quick", "stderr": "x1"},
            "error",
            "تعذّرت القراءة",
        ),
    ],
)
def test_update_result_messages(state, level, needle):
    from ui import home_page

    got_level, text = home_page._update_result_message(state)
    assert got_level == level and needle in text


def test_failed_update_toast_hides_traceback_but_logs_it(caplog):
    from ui import home_page

    with caplog.at_level("ERROR"):
        _, text = home_page._update_result_message(
            {
                "status": "failed",
                "stderr": "Traceback (most recent call last): boom",
                "returncode": 1,
            }
        )
    assert "Traceback" not in text and "boom" not in text
    assert "boom" in caplog.text


def test_admin_update_button_uses_runner_not_blocking_popen():
    src = _read("secret_admin_panel.py")
    assert "communicate(" not in src and "subprocess.Popen" not in src
    assert "update_runner.start(" in src


# ---------- خطأ scope="fragment" (البند 1) ----------


def test_admin_panel_has_no_raw_fragment_rerun():
    src = _read("secret_admin_panel.py")
    # الاستدعاء الحقيقي الوحيد جوه _rerun_here (محاط بـ try)، والباقي بيستخدم الدالة دي
    lines = [
        ln for ln in src.splitlines() if ln.strip() == 'st.rerun(scope="fragment")'
    ]
    assert len(lines) == 1
    assert src.count("_rerun_here()") >= 3  # تعريف + موضعين
    assert "        st.rerun(scope=" not in src.replace(
        '    try:\n        st.rerun(scope="fragment")', ""
    )


def test_rerun_here_falls_back_to_full_rerun(monkeypatch):
    import secret_admin_panel as sap

    calls = []

    def fake_rerun(scope="app"):
        calls.append(scope)
        if scope == "fragment":
            raise sap.st.errors.StreamlitAPIException("not in fragment rerun")

    monkeypatch.setattr(sap.st, "rerun", fake_rerun)
    sap._rerun_here()
    assert calls == ["fragment", "app"]


def test_rerun_here_uses_fragment_scope_when_allowed(monkeypatch):
    import secret_admin_panel as sap

    calls = []
    monkeypatch.setattr(sap.st, "rerun", lambda scope="app": calls.append(scope))
    sap._rerun_here()
    assert calls == ["fragment"]


def test_invalid_layout_context_error_is_a_streamlit_api_exception():
    import streamlit as st

    assert issubclass(
        st.errors.StreamlitInvalidLayoutContextError, st.errors.StreamlitAPIException
    )


# ---------- الوضع الغامق الافتراضي (البند 2) ----------


def test_dark_default_script_forces_dark_only_when_nothing_was_chosen():
    """الغامق افتراضي، والفاتح اللي المستخدم اختاره بيفضل فاتح.

    البند V14: السكربت القديم كان بيكتب "Dark" على كل تحميل، فالفاتح ماكانش
    بيوصل أصلاً. دلوقتي اختيار "Light" صريح بيخرج من السكربت قبل أي كتابة.
    """
    import utils

    js = utils._DARK_DEFAULT_JS
    assert "'stActiveTheme-' + window.location.pathname + '-v2'" in js
    assert "stored === '\"Light\"'" in js and "return" in js  # الفاتح بيتساب
    assert "'\"Dark\"'" in js
    assert "window.location.reload()" in js
    assert "bcDarkForcedAt" in js and "__bcDarkDefault" in js  # حارس ضد تكرار reload


def test_dark_default_script_is_injected_with_light_css(monkeypatch, tmp_path):
    import utils

    (tmp_path / "light.css").write_text(":root{--a:1}", encoding="utf-8")
    html = []
    monkeypatch.setattr(utils.st, "markdown", lambda *a, **k: None)
    monkeypatch.setattr(utils.st, "html", lambda s, **k: html.append(s))
    utils.load_light_theme_css(str(tmp_path))
    assert any("__bcDarkDefault" in h for h in html)


def test_light_theme_still_configured():
    cfg = _read(".streamlit", "config.toml")
    assert "[theme.light]" in cfg  # الوضع الفاتح لسه متاح


# ---------- السرعة (البند 6) ----------


class _FakeScraper:
    def __init__(self, df):
        self.df = df
        self.calls = 0
        self.marker = "kept"

    async def get_latest_yields_async(self, force_refresh=False):
        self.calls += 1
        return None if self.df is None else self.df.copy()


def test_run_scoped_scraper_fetches_live_once_for_all_adapters():
    import update_data

    df = pd.DataFrame({"tenor": [91], "yield": [25.0]})
    inner = _FakeScraper(df)
    wrapped = update_data._RunScopedScraper(inner)
    a = asyncio.run(wrapped.get_latest_yields_async(force_refresh=True))
    a.loc[0, "yield"] = 99  # تعديل نسخة المستدعي ميأثرش على التاني
    b = asyncio.run(wrapped.get_latest_yields_async(force_refresh=True))
    assert inner.calls == 1
    assert b.loc[0, "yield"] == 25.0
    assert wrapped.marker == "kept"  # باقي الدوال بتتفوّض للـ scraper الأصلي


def test_run_scoped_scraper_does_not_cache_empty_results():
    import update_data

    inner = _FakeScraper(None)
    wrapped = update_data._RunScopedScraper(inner)
    asyncio.run(wrapped.get_latest_yields_async())
    asyncio.run(wrapped.get_latest_yields_async())
    assert inner.calls == 2


def test_update_main_uses_run_scoped_scraper():
    assert "_RunScopedScraper(CbeScraper())" in _read("update_data.py")


class _FakePage:
    def __init__(self, fail=False):
        self.fail = fail
        self.sigs = iter(["1:10", "1:10", "1:10", "1:10"])

    async def wait_for_function(self, js, timeout=None):
        if self.fail:
            raise RuntimeError("no table")

    async def evaluate(self, js):
        return next(self.sigs)


def test_wait_for_table_ready_returns_when_stable(monkeypatch):
    from cbe_scraper import CbeScraper

    slept = []

    async def fake_sleep(s):
        slept.append(s)

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    asyncio.run(CbeScraper._wait_for_table_ready(object(), _FakePage(), 5))
    assert 2 not in slept  # مفيش انتظار ثابت ثانيتين


def test_wait_for_table_ready_falls_back_to_fixed_wait(monkeypatch):
    from cbe_scraper import CbeScraper

    slept = []

    async def fake_sleep(s):
        slept.append(s)

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)
    asyncio.run(CbeScraper._wait_for_table_ready(object(), _FakePage(fail=True), 5))
    assert slept == [2]


def test_scraper_no_longer_waits_for_networkidle_or_fixed_sleep():
    src = _read("cbe_scraper.py")
    assert 'wait_until="networkidle"' not in src
    assert not re.search(r"await asyncio\.sleep\(2\)[\s\S]{0,120}أخذ لقطة", src)
    assert 'wait_until="domcontentloaded"' in src


# ---------- زر «محفظتي» ----------


def test_portfolio_section_is_registered_and_fragment_safe():
    app_src = _read("app.py")
    assert "render_portfolio_fragment" in app_src
    from ui import portfolio

    assert portfolio.render_portfolio_fragment is not None
    assert "rerun_here" in _read("ledger_auth.py")


def test_ledger_rerun_here_falls_back(monkeypatch):
    import ledger_auth

    calls = []

    def fake_rerun(scope="app"):
        calls.append(scope)
        if scope == "fragment":
            raise ledger_auth.st.errors.StreamlitAPIException("x")

    monkeypatch.setattr(ledger_auth.st, "rerun", fake_rerun)
    ledger_auth.rerun_here()
    assert calls == ["fragment", "app"]


# ---------- الـ workflows (A, B, C, telegram_test) ----------


def _wf(name):
    yaml = pytest.importorskip("yaml")
    with open(os.path.join(ROOT, ".github", "workflows", name), encoding="utf-8") as f:
        return yaml.safe_load(f)


def test_scrape_workflow_alerts_when_crash_outside_update_step():
    steps = _wf("scheduled_scrape.yml")["jobs"]["scrape"]["steps"]
    upd = [s for s in steps if s.get("id") == "update"]
    assert upd and upd[0]["run"] == "python update_data.py --force-refresh"
    # خطوة تسجيل فشل الشريط كمان شغالة على failure()، فبنختار خطوة تنبيه تليجرام نفسها
    alert = [
        s
        for s in steps
        if "failure()" in str(s.get("if", "")) and "--fail" in str(s.get("run", ""))
    ]
    assert len(alert) == 1
    assert "steps.update.outcome != 'failure'" in alert[0]["if"]
    assert "--fail" in alert[0]["run"]
    assert alert[0]["env"]["T"] == "${{ secrets.TELEGRAM_BOT_TOKEN }}"
    assert 'echo "$T"' not in alert[0]["run"]


def test_backup_workflow_curl_alerts_fail_loudly():
    steps = _wf("db_backup.yml")["jobs"][next(iter(_wf("db_backup.yml")["jobs"]))][
        "steps"
    ]
    curls = [s["run"] for s in steps if "api.telegram.org" in s.get("run", "")]
    assert len(curls) == 2 and all("--fail" in c for c in curls)


def test_ledger_workflow_has_failure_telegram_step():
    steps = _wf("ledger_alerts.yml")["jobs"]["alert"]["steps"]
    last = steps[-1]
    assert last["if"] == "failure()" and "--fail" in last["run"]
    assert last["env"]["T"] == "${{ secrets.TELEGRAM_BOT_TOKEN }}"


def test_telegram_test_workflow_is_manual_minimal_and_does_not_echo_secrets():
    d = _wf("telegram_test.yml")
    on = d.get("on", d.get(True))
    assert list(on) == ["workflow_dispatch"]
    assert d["permissions"] == {}
    steps = d["jobs"]["send-test"]["steps"]
    assert len(steps) == 1 and "uses" not in steps[0]
    env = steps[0]["env"]
    assert env["T"] == "${{ secrets.TELEGRAM_BOT_TOKEN }}"
    assert env["C"] == "${{ secrets.TELEGRAM_CHAT_ID }}"
    run = steps[0]["run"]
    assert 'echo "$T"' not in run and "set -x" not in run
    assert "--fail-with-body" in run and "exit 1" in run


# ---------- زر اختبار تليجرام (التصميم المعتمد) ----------


def test_telegram_send_test_button_is_small():
    src = _read("secret_admin_panel.py")
    # الزرار لسه صغير: عرضه على قد محتواه، مش عرض عمود كامل
    assert re.search(r'st\.button\(\s*"إرسال 📨",\s*width="content"', src)
    assert 'help="' not in src.split("إرسال 📨")[1][:120]  # tooltip بيبوّظ الـ CSS


# ---------- من غير انتظار عند كلمة المرور الغلط ----------


def test_no_sleep_anywhere_in_login_paths():
    for name in ("secret_admin_panel.py", "ledger_auth.py"):
        assert "sleep(" not in _read(name), name


def test_admin_lock_is_instant_and_counts_across_sessions(monkeypatch):
    import secret_admin_panel as sap

    monkeypatch.setattr(sap.st, "session_state", {}, raising=False)
    sap._admin_fails.clear()
    monkeypatch.setattr(sap, "_admin_global_locked_until", 0.0)
    assert sap._admin_login_locked() is False
    t0 = time.time()
    for _ in range(sap._ADMIN_GLOBAL_MAX_FAILS):
        sap._record_admin_fail()
    assert time.time() - t0 < 0.5  # مفيش انتظار
    assert sap._admin_login_locked() is True  # قفل فوري لكل الجلسات
    monkeypatch.setattr(sap, "_admin_global_locked_until", 0.0)
    sap.st.session_state["admin_locked_until"] = time.time() + 60
    assert sap._admin_login_locked() is True  # قفل الجلسة
    sap.st.session_state["admin_locked_until"] = time.time() - 1
    assert sap._admin_login_locked() is False


def test_admin_login_checks_lock_before_verifying_password():
    src = _read("secret_admin_panel.py")
    assert src.index("_admin_login_locked():") < src.index("self.auth.verify(password)")


# ---------- من غير مؤشرات تحميل ----------


def test_no_visible_spinner_calls_left():
    import glob

    for path in glob.glob(os.path.join(ROOT, "*.py")) + glob.glob(
        os.path.join(ROOT, "ui", "*.py")
    ):
        src = open(path, encoding="utf-8").read()
        assert "st.spinner(" not in src, path
        assert "st.progress(" not in src, path


def test_cache_decorators_do_not_show_running_text():
    import re

    for name in ("postgres_manager.py", "db_manager.py", "secret_admin_panel.py"):
        src = _read(name)
        for m in re.finditer(r"@st\.cache_(data|resource)([^\n]*)", src):
            assert "show_spinner=False" in m.group(2), (name, m.group(0))
    assert "show_spinner=False" in _read("ui", "home_page.py")


def test_css_hides_status_widget_spinner_and_skeleton():
    css = _read("css", "polish.css")
    for sel in ("stStatusWidget", "stSpinner", "stSkeleton"):
        assert sel in css


def test_update_progress_poller_renders_nothing(monkeypatch):
    from ui import home_page

    seen = []
    monkeypatch.setattr(home_page.st, "info", lambda *a, **k: seen.append("info"))
    monkeypatch.setattr(home_page.st, "rerun", lambda *a, **k: seen.append("rerun"))
    src = _read("ui", "home_page.py")
    assert (
        "جاري التحديث"
        not in src.split("def render_update_status")[0].split(
            "_update_progress_poller"
        )[-1]
    )
    assert (
        "st.info"
        not in src.split("def _update_progress_poller")[1].split(
            "def render_update_status"
        )[0]
    )


def test_notify_success_and_error_both_auto_dismiss(monkeypatch):
    import utils

    calls = []
    monkeypatch.setattr(utils.st, "html", lambda body, **k: calls.append(body))
    utils.notify("success", "تم")
    utils.notify("info", "معلومة")
    utils.notify("error", "فشل\nتفاصيل <b>x</b>")
    utils.notify("warning", "تحذير")
    ms = lambda h: int(h.split('data-ms="')[1].split('"')[0])  # noqa: E731
    assert ms(calls[0]) == utils.TOAST_SUCCESS_SECONDS * 1000 <= 15000
    assert ms(calls[1]) == utils.TOAST_SUCCESS_SECONDS * 1000
    # الأخطاء والتحذيرات بقت بتختفي لوحدها بعد مدة أطول من رسائل النجاح
    assert ms(calls[2]) == utils.TOAST_ERROR_SECONDS * 1000 == 20000
    assert ms(calls[3]) == utils.TOAST_ERROR_SECONDS * 1000
    assert 'data-level="error"' in calls[2] and 'data-level="warning"' in calls[3]
    assert (
        "&lt;b&gt;" in calls[2] and "<b>" not in calls[2]
    )  # النص متهرّب (مفيش HTML injection)
    assert calls[2].count("<p>") == 2  # عنوان + تفاصيل
    ids = {c.split('data-id="')[1].split('"')[0] for c in calls}
    assert len(ids) == 4  # كل رسالة ليها id فريد، فمفيش رسالة بتتبلع


def test_action_messages_are_overlay_not_inline():
    """رسائل نتيجة الأزرار لازم تعدي على notify (toast) مش st.success/st.error جوه الصفحة."""
    import re

    for rel, forbidden_ok in [
        (("ui", "home_page.py"), 0),
        (("ledger_auth.py",), 2),  # فورم القفل: رسايل الحالة الثابتة بس
        (("secret_admin_panel.py",), 10),  # رسايل حالة ثابتة (مش نتيجة زرار)
    ]:
        src = _read(*rel)
        inline = re.findall(r"st\.(?:success|error)\(", src)
        assert len(inline) <= forbidden_ok, (rel, len(inline))
    assert _read("ui", "home_page.py").count("notify(level, text)") == 1


def test_quick_update_result_uses_toast_without_layout_widgets(monkeypatch):
    from ui import home_page

    got = []
    monkeypatch.setattr(home_page, "notify", lambda lvl, txt, **k: got.append(lvl))
    cur = {"status": "failed", "run_id": 6, "kind": "quick", "stderr": "boom"}
    monkeypatch.setattr(home_page.update_runner, "get_state", lambda: dict(cur))
    import streamlit as st

    st.session_state.pop("update_seen_run", None)
    home_page.render_update_status()  # أول فتح: نتيجة قديمة، مفيش رسالة
    assert got == []
    cur["run_id"] = 7  # تحديث جديد خلّص أثناء الجلسة
    home_page.render_update_status()
    home_page.render_update_status()  # مرة واحدة بس لكل جلسة
    assert got == ["error"]


def test_toast_css_fixed_centered_rtl_with_accents_and_cap():
    css = _read("css", "polish.css")
    for needle in (
        "#bc-toast-root",
        "position: fixed",
        "left: 50%",
        ".bc-toast.bc-success",
        ".bc-toast.bc-error",
        ".bc-toast.bc-warning",
        ".bc-toast-x",
        "width: 40px",
        "nth-last-child(n+5)",
        "direction: rtl",
        ".bc-toast-src",
    ):
        assert needle in css, needle


def test_toast_js_is_in_the_single_theme_script_and_unused_st_toast():
    import utils

    assert "__bcToastMgr" in utils._TOAST_JS
    assert "{_TOAST_JS}" in _read("utils.py")
    assert utils.TOAST_SUCCESS_SECONDS <= 15
    for rel in ("ui/home_page.py", "secret_admin_panel.py", "ledger_auth.py"):
        assert "st.toast(" not in _read(*rel.split("/"))


def test_home_page_has_logger_for_swallowed_date_parse():
    from ui import home_page

    assert hasattr(home_page, "logger")


def test_sqlite_save_failure_is_raised_not_swallowed(tmp_path, monkeypatch):
    """فشل حفظ SQLite لازم يوصل للمتصل، وإلا التحديث يبان ناجح وهو ما اتحفظش."""
    import pandas as pd
    import pytest

    import constants as C
    from db_manager import SQLiteDBManager

    monkeypatch.setattr("db_manager.DATA_DIR", tmp_path)
    db = SQLiteDBManager("t.db")
    with db.engine.begin() as conn:
        conn.exec_driver_sql(f'DROP TABLE "{C.TABLE_NAME}"')
    df = pd.DataFrame(
        {
            C.TENOR_COLUMN_NAME: [91],
            C.YIELD_COLUMN_NAME: [25.0],
            C.SESSION_DATE_COLUMN_NAME: ["01/11/2026"],
            C.DATE_COLUMN_NAME: ["2026-11-01 10:00:00"],
        }
    )
    with pytest.raises(Exception):
        db.save_data(df)


def test_container_data_store_falls_back_to_sqlite_when_postgres_fails(
    monkeypatch, tmp_path
):
    """الصفحة الرئيسية بتاخد المخزن من الحاوية: فشل PostgreSQL مايوقعهاش."""
    import streamlit as st

    import db_manager
    from dependency_container import DependencyContainer
    from treasury_core.ports import HistoricalDataStore

    class Boom:
        def __init__(self):
            raise RuntimeError("pg down")

    st.cache_resource.clear()
    monkeypatch.setenv("POSTGRES_URI", "postgresql://x@localhost:1/none")
    monkeypatch.setattr(db_manager, "PostgresDBManager", Boom)
    monkeypatch.setattr(db_manager, "DATA_DIR", tmp_path)
    try:
        store = DependencyContainer().get(HistoricalDataStore)
        assert isinstance(store, db_manager.SQLiteDBManager)
    finally:
        st.cache_resource.clear()


def test_get_latest_yields_works_inside_a_running_loop(monkeypatch):
    """كان create_task(...).result() بيرمي InvalidStateError لو في loop شغال."""
    import asyncio

    import pandas as pd

    from cbe_scraper import CbeScraper

    scraper = CbeScraper.__new__(CbeScraper)
    scraper.is_windows = True

    async def fake(self, force_refresh=False):
        return pd.DataFrame({"a": [1]})

    monkeypatch.setattr(CbeScraper, "get_latest_yields_async", fake)

    async def inside():
        return scraper.get_latest_yields()

    out = asyncio.run(inside())
    assert out is not None and len(out) == 1
    assert len(scraper.get_latest_yields()) == 1  # وبدون loop


def test_postgres_history_failure_is_not_cached_as_empty(monkeypatch):
    """عطل مؤقت في القاعدة ماينفعش يتخزّن كـ "مفيش بيانات" لمدة 10 دقايق."""
    import pandas as pd
    import streamlit as st

    import constants as C
    import postgres_manager as pm

    st.cache_data.clear()
    mgr = pm.PostgresDBManager.__new__(pm.PostgresDBManager)

    class BadEngine:
        def connect(self):
            raise RuntimeError("db hiccup")

    mgr.engine = BadEngine()
    assert mgr.load_all_historical_data().empty  # مفيش استثناء للمتصل

    calls = []

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class GoodEngine:
        def connect(self):
            calls.append(1)
            return Conn()

    monkeypatch.setattr(
        pm.pd,
        "read_sql_query",
        lambda *a, **k: pd.DataFrame(
            {
                C.TENOR_COLUMN_NAME: [91],
                C.YIELD_COLUMN_NAME: [25.0],
                C.SESSION_DATE_COLUMN_NAME: ["01/11/2026"],
                C.DATE_COLUMN_NAME: ["2026-11-01T10:00:00+00:00"],
            }
        ),
    )
    mgr.engine = GoodEngine()
    out = mgr.load_all_historical_data()
    assert calls and not out.empty  # المحاولة التانية اتنفذت فعلًا (مش من الكاش)
    st.cache_data.clear()


def test_scheduled_scrape_bypasses_cache():
    """التشغيل المجدول لازم يجلب حي: الكاش (12 ساعة) كان هيعمي إعادة المحاولة كل ساعة."""
    src = _read(".github", "workflows", "scheduled_scrape.yml")
    assert "python update_data.py --force-refresh" in src


def test_secondary_db_save_failure_is_reported_not_logged_as_success(monkeypatch):
    import asyncio

    import update_data as ud

    class A:
        pass

    class B:
        pass

    results = {A: True, B: None}
    alerts = []

    async def fake_fetch(scraper, adapter, force_refresh=False):
        return results[type(adapter)]

    monkeypatch.setattr(ud, "_check_required_env_vars", lambda: None)
    monkeypatch.setattr(ud, "_initialize_services", lambda: [A(), B()])
    monkeypatch.setattr(ud, "_init_failure_tracker", lambda engine=None: None)
    monkeypatch.setattr(ud, "CbeScraper", lambda: object())
    monkeypatch.setattr(ud, "_RunScopedScraper", lambda inner: inner)
    monkeypatch.setattr(ud, "safe_fetch_and_update", fake_fetch)
    monkeypatch.setattr(ud, "_process_update_result_blocking", lambda *a, **k: None)
    monkeypatch.setattr(
        ud,
        "_send_alert",
        lambda msg, severity="info", kind=None, **k: alerts.append(kind),
    )
    asyncio.run(ud.main(False))
    assert alerts == ["secondary_save_failed"]

    alerts.clear()
    results[B] = True
    asyncio.run(ud.main(False))
    assert alerts == []


def test_my_open_bills_use_display_numbers(monkeypatch):
    import ledger
    import ledger_auth
    from ui import historical_data_view as hv

    rows = [
        {"id": 7, "sold_on": None, "actual_credit_date": None},
        {"id": 9, "sold_on": None, "actual_credit_date": None},
    ]

    class FakeStore:
        def list_all(self):
            return rows

    monkeypatch.setattr(ledger_auth, "is_authenticated", lambda: True)
    monkeypatch.setattr(ledger, "LedgerStore", FakeStore)
    monkeypatch.setattr(ledger, "is_open", lambda r: r["id"] == 9)
    out = hv._my_open_bills()
    # الرقم بقى الـid نفسه (2027-01-02): الحذف مابيعيدش الترقيم، والتطبيق
    # بيعرض نفس الرقم.
    assert [ledger.display_no(r) for r in out] == [9]


def test_admin_panel_error_is_not_shown_to_visitors(monkeypatch):
    import secret_admin_panel as sap

    shown = []
    monkeypatch.setenv("ADMIN_PANEL_PASSWORD", "x")
    monkeypatch.setenv("ENABLE_ADMIN_PANEL", "true")

    class Boom:
        def __init__(self, *a, **k):
            raise RuntimeError("secret-detail-host.example")

    monkeypatch.setattr(sap, "SecretAdminPanel", Boom)
    monkeypatch.setattr(sap.st, "error", lambda m, *a, **k: shown.append(m))
    sap.render_secret_admin_panel(object())
    assert shown == []


def test_admin_alert_cache_path_matches_update_data():
    import secret_admin_panel as sap
    import update_data as ud

    assert os.path.abspath(sap.ALERT_CACHE_FILE) == os.path.abspath(
        str(ud.ALERT_CACHE_FILE)
    )


# ---------------- نتيجة الصفحة (dict) من main() ----------------
def _run_main_with_page_state(monkeypatch, state):
    """main() بالكامل، والجلب بس متستبدل: النتيجة dict بحالة الصفحة."""
    import update_data as ud

    alerts = []
    posts = []

    class FakeAdapter:
        engine = None

        def get_latest_session_date(self):
            return "03/12/2026"

        def detect_data_gaps(self):
            return []

    async def fake_fetch(*a, **k):
        return {"state": state, "reason": "رؤوس الأعمدة بقت نصوص"}

    monkeypatch.setattr(ud, "safe_fetch_and_update", fake_fetch)
    monkeypatch.setattr(ud, "_initialize_services", lambda: [FakeAdapter()])
    monkeypatch.setattr(ud, "_init_failure_tracker", lambda **k: None)
    monkeypatch.setattr(
        ud, "_send_alert", lambda *a, **k: alerts.append(k.get("kind") or "send_alert")
    )
    monkeypatch.setattr(ud, "_post_alarm_text", lambda text: posts.append(text) or True)
    monkeypatch.setattr(ud, "_telegram_alarm", lambda *a, **k: alerts.append("alarm"))
    monkeypatch.setattr(
        ud, "_check_and_send_telegram_alerts_blocking", lambda *a, **k: None
    )
    monkeypatch.setattr(
        ud, "_check_missed_auction", lambda *a, **k: alerts.append("missed")
    )
    monkeypatch.setattr(ud, "LAST_RESULT", "unset", raising=False)
    asyncio.run(ud.main(True))
    return ud.LAST_RESULT, alerts, posts


def test_not_published_page_ends_green_without_an_update_failed_alert(monkeypatch):
    last, alerts, posts = _run_main_with_page_state(monkeypatch, "NOT_PUBLISHED")
    assert last == "no_new_data"  # مش "failed"
    assert "update_failed" not in alerts
    assert "alarm" not in alerts
    assert posts == []  # سكوت
    assert "missed" in alerts  # مسار «مفيش بيانات» بيفحص العطاء الفايت


def test_layout_changed_page_ends_green_with_exactly_one_alert(monkeypatch):
    last, alerts, posts = _run_main_with_page_state(monkeypatch, "LAYOUT_CHANGED")
    assert last == "layout_changed"
    assert "update_failed" not in alerts
    assert len(posts) == 1
    assert "رؤوس الأعمدة بقت نصوص" in posts[0]
    assert "missed" not in alerts  # الشكل اتغير = مش وقته نحكم على العطاء


# ---------------- layout_changed في الواجهة والرنر ----------------
def test_parse_result_keeps_layout_changed():
    assert update_runner.parse_result("BC_RESULT: layout_changed\n") == "layout_changed"
    assert update_runner.parse_result("BC_RESULT: nonsense\n") is None


def test_layout_changed_result_shows_a_clear_warning_line():
    import ui.home_page as home_page

    level, text = home_page._update_result_message(
        {"kind": "full", "status": "success", "result": "layout_changed"}
    )
    assert level == "warning"  # مش «تم التحديث بنجاح» العام ولا أحمر
    assert "شكل صفحة نتائج" in text
    assert "لم تُقرأ النتائج" in text


# ---------------- سحب ناقص = تنبيه واحد ----------------
def test_partial_scrape_sends_one_alert_and_keeps_the_run_red(monkeypatch):
    """المسار الحقيقي: safe_fetch_and_update → cbe_scraper → save_data بيرمي.

    الاختبار القديم كان بيمونكي safe_fetch_and_update نفسه ويرمي الاستثناء على طول،
    فالـ except اللي جوه cbe_scraper (اللي كان بيبلع الخطأ ويرجّع None) ما كانش
    بيتنفّذ أبدًا. النتيجة: الاختبار كان بيعدّي والكود بيبعت تنبيهين (مراجعة 2026-12-09).
    """
    import pandas as pd

    import cbe_scraper
    import update_data as ud
    from scrape_guards import PartialScrapeError

    alerts = []

    class FakeAdapter:
        engine = None

        def get_latest_session_date(self):
            return "03/12/2026"

        def detect_data_gaps(self):
            return []

        def load_latest_data(self):
            return None, (None, None)

        def is_duplicate_data(self, df):
            return False, ""

        def save_data(self, df):
            raise PartialScrapeError("03/12/2026", [273])

    class FakeSource:
        last_page_state = ""
        last_page_reason = ""

        async def get_latest_yields_async(self, force_refresh=False):
            return pd.DataFrame(
                {
                    "tenor": [91],
                    "yield": [27.5],
                    "session_date": ["03/12/2026"],
                }
            )

    async def real_fetch_path(*args, **kwargs):
        # نفس سلسلة الإنتاج: safe_fetch_and_update → fetch_and_update_data_async
        return await cbe_scraper.fetch_and_update_data_async(
            data_source=FakeSource(), data_store=FakeAdapter()
        )

    monkeypatch.setattr(ud, "safe_fetch_and_update", real_fetch_path)
    monkeypatch.setattr(ud, "_initialize_services", lambda: [FakeAdapter()])
    monkeypatch.setattr(ud, "_init_failure_tracker", lambda **k: None)
    monkeypatch.setattr(
        ud, "_send_alert", lambda *a, **k: alerts.append(k.get("kind") or "send_alert")
    )
    monkeypatch.setattr(ud, "_post_alarm_text", lambda text: True)
    monkeypatch.setattr(ud, "_telegram_alarm", lambda *a, **k: alerts.append("alarm"))
    monkeypatch.setattr(
        ud, "_check_and_send_telegram_alerts_blocking", lambda *a, **k: None
    )

    with pytest.raises(PartialScrapeError):
        asyncio.run(ud.main(True))  # التشغيلة تفضل حمرا

    assert "update_failed" not in alerts  # مفيش رسالة تانية لنفس العطل
    assert "alarm" not in alerts  # وتنبيه الحارس مش متكرر من هنا
