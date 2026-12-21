"""Audit: every Telegram path with a mocked network. Dummy data only, no real secrets."""

import importlib.util
import json
import logging
import os
import pathlib
import shutil
import subprocess
import sys
import textwrap
from datetime import date, timedelta
from unittest import mock

import pytest
import requests
from sqlalchemy import create_engine, text

import ledger
import update_data as U
from tests import support

TOKEN = "123456:DUMMY-TOKEN-abcdef"
CHAT = "-100999"


@pytest.fixture(autouse=True)
def env(monkeypatch, tmp_path):
    monkeypatch.setenv("TELEGRAM_BOT_TOKEN", TOKEN)
    monkeypatch.setenv("TELEGRAM_CHAT_ID", CHAT)
    d = (
        U.AlertManager.__init__.__defaults__
    )  # cache_file default is bound at import time
    monkeypatch.setattr(
        U.AlertManager.__init__, "__defaults__", (tmp_path / "c.json",) + tuple(d[1:])
    )


def _load_script():
    p = os.path.join(
        os.path.dirname(__file__), "..", "scripts", "ledger_maturity_alert.py"
    )
    spec = importlib.util.spec_from_file_location("lma", p)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


ALERT = {
    "tenor": "91",
    "latest_yield": 27.5,
    "previous_yield": 26.0,
    "change_percent": 1.5,
    "direction": "زيادة",
    "latest_date": "2026-12-01",
    "previous_date": "2026-11-24",
}


def _resp(ok=True, code=200, body="{}"):
    r = mock.Mock()
    r.ok = ok
    r.status_code = code
    r.text = body
    return r


# ---- 1. yield alert sender
def test_yield_sender_url_payload():
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as p:
        assert U._send_telegram_alert_sync(ALERT) is True
    url = p.call_args.args[0]
    kw = p.call_args.kwargs
    assert url == f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    assert kw["json"]["chat_id"] == CHAT and kw["json"]["parse_mode"] == "HTML"
    assert kw["timeout"] == 10
    assert "<b>" in kw["json"]["text"] and "1.500%" in kw["json"]["text"]


def test_yield_message_escapes_html():
    a = dict(ALERT, tenor="<script>&", direction="<i>x")
    t = U._generate_telegram_message(a)
    assert "<script>" not in t and "&lt;script&gt;&amp;" in t and "<i>x" not in t


def test_yield_sender_missing_secrets(monkeypatch):
    monkeypatch.delenv("TELEGRAM_BOT_TOKEN")
    with mock.patch.object(U.HTTP_SESSION, "post") as p:
        assert U._send_telegram_alert_sync(ALERT) is False
    p.assert_not_called()


def test_yield_sender_http_error_false(caplog):
    with mock.patch.object(
        U.HTTP_SESSION,
        "post",
        return_value=_resp(False, 400, "Bad Request: can't parse"),
    ):
        assert U._send_telegram_alert_sync(ALERT) is False


def test_token_not_in_logs_on_connection_error(caplog):
    caplog.set_level(logging.DEBUG)
    err = requests.ConnectionError(
        f"HTTPSConnectionPool(host='api.telegram.org', port=443): Max retries exceeded with url: /bot{TOKEN}/sendMessage"
    )
    with mock.patch.object(U.HTTP_SESSION, "post", side_effect=err):
        assert U._send_telegram_alert_sync(ALERT) is False
    assert TOKEN not in caplog.text, "TOKEN LEAKED INTO LOG"


def test_ledger_script_network_error_returns_false_no_token(capsys):
    m = _load_script()
    err = requests.ConnectionError(f"url: /bot{TOKEN}/sendMessage")
    with mock.patch.object(m.requests, "post", side_effect=err):
        assert m.send("x") is False
    assert TOKEN not in capsys.readouterr().out


# ---- 2. dedup + retry via sent_alerts
def test_dedupe_retry_and_mark(tmp_path):
    eng = create_engine("sqlite://")
    support.ensure_sent_alerts(eng)

    class DB:
        engine = eng

        def check_yield_changes(self, threshold_percent):
            return [dict(ALERT)]

    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp(False, 500)) as p:
        U._check_and_send_telegram_alerts_blocking(DB())
        assert p.call_count == 1
    with eng.connect() as c:
        assert (
            c.execute(text("select count(*) from sent_alerts")).scalar() == 0
        )  # failed: not marked
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as p:
        U._check_and_send_telegram_alerts_blocking(DB())
        assert p.call_count == 1  # retried
    with eng.connect() as c:
        assert c.execute(text("select count(*) from sent_alerts")).scalar() == 1
    # new process: file cache gone, DB still dedups
    (tmp_path / "c.json").unlink(missing_ok=True)
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as p:
        U._check_and_send_telegram_alerts_blocking(DB())
        p.assert_not_called()


def test_alerts_disabled_env(monkeypatch):
    monkeypatch.setenv("ALERTS_ENABLED", "false")
    with mock.patch.object(U.HTTP_SESSION, "post") as p:
        U._check_and_send_telegram_alerts_blocking(mock.Mock())
    p.assert_not_called()


# ---- 3. failure / stale / no-data alarms: Sentry/Slack AND Telegram, once per day per kind
@pytest.fixture
def alarm_engine(monkeypatch):
    eng = create_engine("sqlite://")
    support.ensure_sent_alerts(eng)
    monkeypatch.setattr(U, "_ALARM_ENGINE", eng)
    monkeypatch.delenv("SLACK_WEBHOOK_URL", raising=False)
    monkeypatch.delenv("SENTRY_DSN", raising=False)
    return eng


def _count(eng):
    with eng.connect() as c:
        return c.execute(text("select count(*) from sent_alerts")).scalar()


def test_failure_streak_goes_to_sentry_and_telegram(monkeypatch, alarm_engine):
    monkeypatch.setenv("SENTRY_DSN", "https://x@o0.ingest.sentry.io/1")
    with mock.patch.object(
        U.HTTP_SESSION, "post", return_value=_resp()
    ) as hp, mock.patch.object(U, "sentry_sdk", create=True) as s, mock.patch.object(
        U, "SENTRY_AVAILABLE", True
    ):
        U._consecutive_failures_alert(4)  # below threshold: nothing
        assert hp.call_count == 0
        U._consecutive_failures_alert(5)
    assert s.capture_message.call_count == 1
    assert hp.call_count == 1
    kw = hp.call_args.kwargs
    assert hp.call_args.args[0] == f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    assert kw["json"]["chat_id"] == CHAT and kw["json"]["parse_mode"] == "HTML"
    assert "5" in kw["json"]["text"] and "🚨" in kw["json"]["text"]


def test_alarm_throttle_once_per_day_per_kind(alarm_engine):
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("x1", "critical", kind="stale_data")
        U._send_alert(
            "x2", "critical", kind="stale_data"
        )  # same day, same kind: throttled
        U._send_alert("y", "warning", kind="no_data")  # other kind: sent
        assert hp.call_count == 2
    assert _count(alarm_engine) == 2
    # next Cairo day: sent again
    import datetime as dt

    real = U.cairo_now()
    with mock.patch.object(
        U, "cairo_now", return_value=real + dt.timedelta(days=1)
    ), mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("x3", "critical", kind="stale_data")
        assert hp.call_count == 1


def test_alarm_throttle_survives_new_process(alarm_engine, tmp_path):
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()):
        U._send_alert("x", "critical", kind="stale_data")
    (tmp_path / "c.json").unlink(missing_ok=True)  # Actions runner: local cache is gone
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("x", "critical", kind="stale_data")
        hp.assert_not_called()


def test_alarm_failed_send_not_marked_and_retried(alarm_engine):
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp(False, 500)):
        U._send_alert("x", "critical", kind="stale_data")
    assert _count(alarm_engine) == 0
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("x", "critical", kind="stale_data")
        assert hp.call_count == 1


def test_alarm_escapes_html_and_never_raises(alarm_engine):
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("<b>&x", "critical", kind="k")
    assert "&lt;b&gt;&amp;x" in hp.call_args.kwargs["json"]["text"]
    with mock.patch.object(U.HTTP_SESSION, "post", side_effect=RuntimeError("boom")):
        U._send_alert("x", "critical", kind="k2")  # must not raise


def test_alarm_token_not_logged_on_network_error(alarm_engine, caplog):
    caplog.set_level(logging.DEBUG)
    err = requests.ConnectionError(
        f"Max retries exceeded with url: /bot{TOKEN}/sendMessage"
    )
    with mock.patch.object(U.HTTP_SESSION, "post", side_effect=err):
        U._send_alert("x", "critical", kind="k")
    assert TOKEN not in caplog.text


def test_alarm_without_secrets_or_kind_or_info(alarm_engine, monkeypatch):
    with mock.patch.object(U.HTTP_SESSION, "post") as hp:
        U._send_alert("x", "critical")  # no kind
        U._send_alert("x", "info", kind="k")  # info never goes to Telegram
        monkeypatch.delenv("TELEGRAM_CHAT_ID")
        U._send_alert("x", "critical", kind="k")  # no secrets
    hp.assert_not_called()


def test_update_failed_telegram_text_has_no_exception_text(alarm_engine):
    secret = "postgresql://u:SECRETPW@h/db"
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert(
            f"فشل التحديث: {secret}",
            "critical",
            kind="update_failed",
            telegram_text="فشل التحديث (OperationalError) - فشل متتالي رقم 2",
        )
    assert "SECRETPW" not in hp.call_args.kwargs["json"]["text"]


def test_no_sentry_no_slack_still_telegram(alarm_engine):
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._send_alert("x", "critical", kind="k")
    assert hp.call_count == 1


def test_process_update_result_no_data_and_stale_call_sites(alarm_engine):
    class DB:
        engine = None

        def get_latest_session_date(self):
            return None

        def detect_data_gaps(self):
            return []

        def check_yield_changes(self, threshold_percent):
            return []

    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        U._process_update_result_blocking(False, DB())
    assert (
        hp.call_count == 1 and "لا توجد بيانات" in hp.call_args.kwargs["json"]["text"]
    )


# ---- 4. ledger alerts end to end (sqlite, dummy)
def _store():
    eng = support.ledger_engine()
    return ledger.LedgerStore(engine=eng)


def _bill(store, maturity):
    b = dict(
        created_on=date(2026, 1, 1),
        yield_rate=26.0,
        tenor_days=91,
        tax_rate=20.0,
        face_value=100000.0,
        purchase_price=97000.0,
        gross_return=3000.0,
        tax_amount=600.0,
        issue_date=date(2026, 1, 1),
        maturity_date=maturity,
    )
    return store.add(b)


def test_ledger_empty_no_send():
    m = _load_script()
    sent = []
    assert (
        m.run(date(2026, 12, 2), [], True, sender=lambda t: sent.append(t) or True) == 0
        and not sent
    )


def test_ledger_day_before_then_due_then_never_again():
    m = _load_script()
    st = _store()
    today = date(2026, 12, 10)
    _bill(st, today + timedelta(days=1))
    sent = []

    def snd(t):
        sent.append(t)
        return True

    assert m.run(today, st.list_all(), True, snd, st) == 1 and len(sent) == 1
    assert "غدًا" in sent[0]
    assert m.run(today, st.list_all(), True, snd, st) == 0  # same stage deduped
    t2 = today + timedelta(days=1)
    assert m.run(t2, st.list_all(), True, snd, st) == 1 and "حان" in sent[1]
    assert m.run(t2, st.list_all(), True, snd, st) == 0
    assert m.run(t2 + timedelta(days=5), st.list_all(), True, snd, st) == 0


def test_ledger_failed_send_retried_not_marked():
    m = _load_script()
    st = _store()
    today = date(2026, 12, 10)
    _bill(st, today)
    assert m.run(today, st.list_all(), True, lambda t: False, st) == -1
    assert m.run(today, st.list_all(), True, lambda t: True, st) == 1


def test_ledger_dry_run_sends_and_marks_nothing(capsys):
    m = _load_script()
    st = _store()
    today = date(2026, 12, 10)
    _bill(st, today)
    sent = []
    assert m.run(today, st.list_all(), False, lambda t: sent.append(t) or True, st) == 1
    assert not sent and "[dry-run]" in capsys.readouterr().out
    assert (st.list_all()[0].get("alert_stage") or 0) == 0


def test_ledger_missed_days_sent_once_as_late():
    m = _load_script()
    st = _store()
    today = date(2026, 12, 10)
    _bill(st, today - timedelta(days=3))
    sent = []
    assert m.run(today, st.list_all(), True, lambda t: sent.append(t) or True, st) == 1
    assert "استحق منذ 3 أيام" in sent[0]
    assert m.run(today, st.list_all(), True, lambda t: True, st) == 0


def test_ledger_send_http(monkeypatch):
    m = _load_script()
    with mock.patch.object(m.requests, "post", return_value=_resp()) as p:
        assert m.send("hello") is True
    assert p.call_args.args[0] == f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    assert p.call_args.kwargs["json"] == {"chat_id": CHAT, "text": "hello"}
    with mock.patch.object(m.requests, "post", return_value=_resp(False, 403)):
        assert m.send("hello") is False
    monkeypatch.delenv("TELEGRAM_CHAT_ID")
    assert m.send("x") is False


def test_ledger_main_modes(monkeypatch, capsys):
    m = _load_script()
    st = _store()
    _bill(st, date.today())
    monkeypatch.setattr(m.ledger, "LedgerStore", lambda: st)
    monkeypatch.delenv("LEDGER_ALERTS_ENABLED", raising=False)
    with mock.patch.object(m.requests, "post") as p:
        assert m.main() == 0
    p.assert_not_called()
    assert "DRY-RUN" in capsys.readouterr().out
    monkeypatch.setenv("LEDGER_ALERTS_ENABLED", "1")
    with mock.patch.object(m.requests, "post", return_value=_resp()) as p:
        assert m.main() == 0
    assert p.call_count == 1 and "SEND" in capsys.readouterr().out


def test_ledger_main_db_down_no_secret_in_output(monkeypatch, capsys):
    m = _load_script()

    def boom():
        raise RuntimeError("postgresql://user:SECRETPW@host/db failed")

    monkeypatch.setattr(m.ledger, "LedgerStore", boom)
    assert m.main() == 1
    assert "SECRETPW" not in capsys.readouterr().out


def test_admin_panel_sender_mock():
    pytest.importorskip("streamlit")
    import secret_admin_panel as S

    obj = S.SecretAdminPanel.__new__(S.SecretAdminPanel)
    obj.telegram_token = TOKEN
    obj.telegram_chat_id = CHAT
    with mock.patch.object(S.requests, "post", return_value=_resp()) as p:
        assert obj._send_telegram("hi") is True
    assert (
        p.call_args.args[0].endswith(f"bot{TOKEN}/sendMessage")
        and p.call_args.kwargs["json"]["chat_id"] == CHAT
    )
    with mock.patch.object(
        S.requests, "post", side_effect=requests.ConnectionError("x")
    ):
        assert obj._send_telegram("hi") is False


def test_data_writing_workflows_share_a_non_cancelling_concurrency_group():
    yaml = pytest.importorskip("yaml")
    base = os.path.join(os.path.dirname(__file__), "..", ".github", "workflows")
    for f, job in (
        ("scheduled_scrape.yml", "scrape"),
        ("manual_sqlite_sync.yml", "sync-sqlite"),
    ):
        d = yaml.safe_load(open(os.path.join(base, f), encoding="utf-8"))
        assert d["jobs"][job]["concurrency"] == {
            "group": "data-commit",
            "cancel-in-progress": False,
        }


def test_alarm_rows_stay_constant_over_a_year(alarm_engine):
    """Bounded storage: one fixed row per alarm kind, updated in place, never one row per alarm."""
    import datetime as dt

    real = U.cairo_now()
    kinds = ["failure_streak", "stale_data", "no_data", "update_failed", "unexpected"]
    with mock.patch.object(U.HTTP_SESSION, "post", return_value=_resp()) as hp:
        for day in range(400):
            with mock.patch.object(
                U, "cairo_now", return_value=real + dt.timedelta(days=day)
            ):
                for k in kinds:
                    U._send_alert("x", "critical", kind=k)
                    U._send_alert("x", "critical", kind=k)  # same day: throttled
    assert hp.call_count == 400 * len(kinds)
    assert _count(alarm_engine) == len(kinds)
    with alarm_engine.connect() as c:
        size = c.execute(
            text("select sum(length(alert_hash)+length(sent_at)) from sent_alerts")
        ).scalar()
    assert size < 600  # payload bytes: a few hundred, forever


def _panel():
    pytest.importorskip("streamlit")
    import secret_admin_panel as S

    obj = S.SecretAdminPanel.__new__(S.SecretAdminPanel)
    obj.telegram_token = TOKEN
    obj.telegram_chat_id = CHAT
    return S, obj


def test_panel_test_message_ok_and_payload():
    S, obj = _panel()
    with mock.patch.object(S.requests, "post", return_value=_resp()) as p:
        assert obj._send_test_message() == (True, "")
    assert p.call_args.args[0] == f"https://api.telegram.org/bot{TOKEN}/sendMessage"
    assert p.call_args.kwargs["json"]["chat_id"] == CHAT


def test_panel_test_message_explains_telegram_error_without_token():
    S, obj = _panel()
    r = _resp(False, 400)
    r.json.return_value = {"ok": False, "description": "Bad Request: chat not found"}
    with mock.patch.object(S.requests, "post", return_value=r):
        ok, why = obj._send_test_message()
    assert ok is False and "chat not found" in why and TOKEN not in why
    err = requests.ConnectionError(f"url /bot{TOKEN}/sendMessage")
    with mock.patch.object(S.requests, "post", side_effect=err):
        ok, why = obj._send_test_message()
    assert ok is False and TOKEN not in why
    obj.telegram_chat_id = None
    assert obj._send_test_message()[0] is False


# ---------------------------------------------------------------------------
# بيئة تشغيل ledger_alerts.yml الحقيقية: sparse checkout لأربع ملفات بس،
# ومفيش pandas ولا streamlit في الـ pip. أي استيراد من utils بيكسر التشغيلة.
# ---------------------------------------------------------------------------
def test_ledger_imports_in_the_alerts_workflow_environment(tmp_path):
    """
    يعيد بيئة ledger_alerts.yml: مجلد فيه ملفات الـ sparse checkout بس،
    وpandas/streamlit متبلوكين. لازم `import ledger` ينجح والنصوص تطلع زي ما هي.
    """
    root = pathlib.Path(__file__).resolve().parent.parent
    sparse = tmp_path / "sparse"
    (sparse / "scripts").mkdir(parents=True)
    for name in ("ledger.py", "constants.py", "timeutil.py", "db_access.py"):
        shutil.copy(root / name, sparse / name)
    shutil.copy(
        root / "scripts" / "ledger_maturity_alert.py",
        sparse / "scripts" / "ledger_maturity_alert.py",
    )
    # أي محاولة لاستيراد pandas أو streamlit تفشل زي ما بتحصل في الـ workflow
    blocked = tmp_path / "blocked"
    blocked.mkdir()
    for mod in ("pandas", "streamlit"):
        (blocked / f"{mod}.py").write_text(
            f"raise ImportError('{mod} is not installed in this environment')\n",
            encoding="utf-8",
        )

    code = textwrap.dedent("""
        import json
        import sys
        from datetime import date

        import ledger

        today = date(2026, 12, 10)
        base = {"face_value": 250000.0, "expected_tax": 2933.59,
                "expected_net": 11734.36}
        out = {
            "tomorrow": ledger.alert_text(
                dict(base, id=1, no=1, days_left=1,
                     maturity_date=date(2026, 12, 11))
            ),
            "today": ledger.alert_text(
                dict(base, id=2, no=2, days_left=0,
                     maturity_date=date(2026, 12, 10))
            ),
            "overdue": ledger.alert_text(
                dict(base, id=3, no=3, days_left=-3,
                     maturity_date=date(2026, 12, 7))
            ),
            "countdown": [ledger.countdown_text(0), ledger.countdown_text(-90000000)],
            "statuses": [ledger.STATUS_LABELS[k] for k in sorted(ledger.STATUS_LABELS)],
            "blocked": [m for m in ("pandas", "streamlit") if m in sys.modules],
        }
        print(json.dumps(out, ensure_ascii=False))
        """)

    env = dict(os.environ)
    env["PYTHONPATH"] = os.pathsep.join([str(sparse), str(blocked)])
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.pop("POSTGRES_URI", None)
    res = subprocess.run(
        [sys.executable, "-c", code],
        cwd=sparse,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert res.returncode == 0, res.stderr
    out = json.loads(res.stdout.strip().splitlines()[-1])

    # مفيش pandas ولا streamlit اتحمّلوا
    assert out["blocked"] == []
    assert out["tomorrow"] == (
        "⏰ الإذن #1 يستحق غدًا (11/12/2026)\n"
        "القيمة الاسمية: 250,000.00 جنيه\n"
        "الضريبة المتوقعة (تقدير): 2,933.59 جنيه\n"
        "الصافي المتوقع (تقدير): 11,734.36 جنيه"
    )
    assert out["today"].startswith("⏰ حان الآن موعد استحقاق الإذن #2 (10/12/2026)")
    assert out["overdue"].startswith("⏰ الإذن #3 استحق منذ 3 أيام (07/12/2026)")
    assert out["countdown"][1] == "تأخّر يوم واحد 1 س"
    assert out["statuses"] == [
        "يقترب من الاستحقاق",
        "مفتوح",
        "استحق دون تسجيل أرقام كشف",
        "تم إيداع قيمته (من كشف الحساب)",
        "تم بيعه (تقدير)",
    ]
