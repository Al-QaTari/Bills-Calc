from datetime import date
from pathlib import Path

import pandas as pd
import yaml

import ledger
import market_compare as mc


def _sessions(rows):
    return mc.prepare_sessions(
        pd.DataFrame(
            {
                "tenor": [r[0] for r in rows],
                "yield": [r[1] for r in rows],
                "session_date": [r[2] for r in rows],
            }
        )
    )


def test_market_line_warns_when_the_issue_week_session_is_missing():
    # عطاء 23/08 ناقص: أقرب عطاء قبل إصدار 25/08 هو 16/08 (فرق 9 أيام)
    s = _sessions([(91, 24.191, "16/08/2026")])
    cmp_ = mc.compare_bill(s, 91, 23.99, date(2026, 8, 25))
    line = mc.bill_line(cmp_)
    assert cmp_["gap_days"] == 9
    assert "⚠️" in line and "9 أيام" in line and "تقدير" in line


def test_market_line_has_no_warning_for_a_normal_gap():
    s = _sessions([(91, 23.99, "23/08/2026")])
    cmp_ = mc.compare_bill(s, 91, 23.99, date(2026, 8, 25))
    assert cmp_["gap_days"] == 2
    assert "⚠️" not in mc.bill_line(cmp_)
    s = _sessions([(182, 25.463, "20/08/2026")])
    assert "⚠️" not in mc.bill_line(mc.compare_bill(s, 182, 25.4, date(2026, 8, 25)))


def _open(**kw):
    r = {c: None for c in ledger._LEDGER_COLS}
    r.update(
        id=1,
        face_value=3_000_000.0,
        yield_rate=24.0,
        tenor_days=91,
        tax_rate=20.0,
        purchase_price=2_830_680.0,
        gross_return=169_320.0,
        tax_amount=33_864.0,
        issue_date=date(2026, 8, 25),
        maturity_date=date(2026, 11, 24),
        confirmed_fields="",
    )
    r.update(kw)
    return r


def test_top_summary_counts_confirmed_purchase_amounts():
    rows = [_open(id=1, actual_purchase_debit=2_830_680.0), _open(id=2)]
    top = ledger.top_summary(rows, date(2026, 9, 1))
    assert top["open_count"] == 2 and top["invested_confirmed_count"] == 1
    assert ledger.top_summary([], date(2026, 9, 1))["invested_confirmed_count"] == 0


def _workflow_steps(text):
    """كل خطوات كل الـ jobs في الملف، مقروءة كـ YAML مش كنص."""
    doc = yaml.safe_load(text)
    return [step for job in doc["jobs"].values() for step in job.get("steps", [])]


def _workflow(path):
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def _scheduled_workflow():
    return _workflow(
        Path(__file__).resolve().parent.parent
        / ".github/workflows/scheduled_scrape.yml"
    )


def test_scheduled_workflow_runs_backfill_insert_only_and_never_fails_the_scrape():
    path = (
        Path(__file__).resolve().parent.parent
        / ".github/workflows/scheduled_scrape.yml"
    )
    steps = _workflow_steps(path.read_text(encoding="utf-8"))
    names = [s.get("name") for s in steps]
    index = next(
        i for i, s in enumerate(steps) if "backfill_history.py" in (s.get("run") or "")
    )
    step = steps[index]
    assert step.get("continue-on-error") is True
    assert "--apply" in step["run"]
    assert step["env"]["POSTGRES_URI"] == "${{ secrets.POSTGRES_URI }}"
    # بعد التحديث، وقبل خطوات إقفال التشغيلة اللي في آخر الوظيفة
    assert names.index("Run data update script") < index
    assert index < names.index("Fail the job if the Telegram check failed")


def test_backfill_writes_postgres_only():
    """نسخة SQLite مابقتش شغل الملء التاريخي: ليها وظيفة لوحدها بتشتغل دايمًا."""
    steps = _workflow_steps(
        (
            Path(__file__).resolve().parent.parent
            / ".github/workflows/scheduled_scrape.yml"
        ).read_text(encoding="utf-8")
    )
    step = next(s for s in steps if "backfill_history.py" in (s.get("run") or ""))
    assert "--target postgres" in step["run"]
    assert "sqlite:" not in step["run"]


# ------------------------------------------------- وظيفة مزامنة نسخة SQLite


def test_the_sync_job_runs_on_every_dispatch_and_after_the_scrape():
    """بتشتغل في كل dispatch (always) لكن بعد السحب بالظبط.

    من غير needs كانت بتشتغل في نفس وقت السحب: concurrency واحدة بتسلسل ومش بتحدد
    مين الأول، فكانت ممكن تقرا PostgreSQL قبل ما الجلسة الجديدة تتكتب ويتأخر
    الملف تشغيلة كاملة وكل الوظايف تفضل خضرا. always() بتحافظ على إنها بتشتغل
    حتى لما البوابة تتخطى السحب أو السحب يفشل.
    """
    job = _scheduled_workflow()["jobs"]["sqlite-sync"]
    assert job["needs"] == ["scrape"]
    assert "always()" in job["if"]
    assert job["permissions"]["contents"] == "write"
    assert job["concurrency"]["group"] == "data-commit"


def test_the_sync_job_runs_the_script_and_never_hides_a_failure():
    steps = _scheduled_workflow()["jobs"]["sqlite-sync"]["steps"]
    step = next(s for s in steps if "sync_sqlite_copy.py" in (s.get("run") or ""))
    assert step["id"] == "sync"
    # من غير continue-on-error: أي فشل بيخلّي التشغيلة حمرا
    assert "continue-on-error" not in step
    assert step["env"]["POSTGRES_URI"] == "${{ secrets.POSTGRES_URI }}"


def test_the_sync_job_commits_only_the_data_files_and_only_when_they_changed():
    """كوميت واحد للاتنين: نسخة SQLite وملف بيانات التطبيق، ومفيش كوميت من غيرهما."""
    steps = _scheduled_workflow()["jobs"]["sqlite-sync"]["steps"]
    step = next(s for s in steps if "git-auto-commit-action" in (s.get("uses") or ""))
    assert step["with"]["file_pattern"] == (
        "data/cbe_historical_data.db,data/app_feed.json"
    )
    assert step["if"] == (
        "steps.sync.outputs.changed == 'true' || "
        "steps.export.outputs.changed == 'true'"
    )
    assert "steps.sync.outputs.newest" in step["with"]["commit_message"]


def test_the_sync_job_tells_him_on_telegram_when_it_fails():
    steps = _scheduled_workflow()["jobs"]["sqlite-sync"]["steps"]
    step = next(s for s in steps if "--notify-failure" in (s.get("run") or ""))
    assert step["if"] == "failure()"
    assert "secrets.TELEGRAM_BOT_TOKEN" in step["env"]["TELEGRAM_BOT_TOKEN"]
    assert "secrets.TELEGRAM_CHAT_ID" in step["env"]["TELEGRAM_CHAT_ID"]
    # لو السكربت نفسه مش موجود، curl بيبعت برضه
    assert "curl" in step["run"]


def test_the_scrape_job_no_longer_writes_or_commits_the_repo_copy():
    """الكاتب الوحيد للملف هو وظيفة المزامنة.

    الكوميت من وظيفة السحب كان بيلف على نفس الملف جوه نفس التشغيلة، وفي 10
    ديسمبر 2026 حرّك الفرع تحت المزامنة فرفض جيت هب رفعها.
    """
    steps = _scheduled_workflow()["jobs"]["scrape"]["steps"]
    uses = [s.get("uses") or "" for s in steps]
    runs = [s.get("run") or "" for s in steps]
    assert not any("git-auto-commit" in u for u in uses)
    assert not any("latest_session" in r for r in runs)
    assert not any("sleep 5s" in r for r in runs)
    assert not any("cbe_historical_data.db" in str(s.get("with") or "") for s in steps)
    # ومفيش إذن كتابة على المستودع بقى: مفيش كوميت من الوظيفة دي
    assert _scheduled_workflow()["jobs"]["scrape"]["permissions"]["contents"] == "read"


def test_the_sync_job_reads_the_branch_tip_not_the_trigger_sha():
    """الافتراضي (sha اللي شغّل التشغيلة) بيقري نسخة قديمة لو الفرع اتحرك."""
    steps = _scheduled_workflow()["jobs"]["sqlite-sync"]["steps"]
    step = next(s for s in steps if "checkout" in (s.get("uses") or ""))
    assert step["with"]["ref"] == "${{ github.ref_name }}"


def test_the_failure_alert_says_what_actually_failed():
    """رسالة الفشل كانت بتقول «الملف متأخر» حتى لما الفشل يكون في الرفع."""
    steps = _scheduled_workflow()["jobs"]["sqlite-sync"]["steps"]
    commit = next(s for s in steps if "git-auto-commit" in (s.get("uses") or ""))
    assert commit["id"] == "commit"
    step = next(s for s in steps if "--notify-failure" in (s.get("run") or ""))
    assert step["env"]["SYNC_OUTCOME"] == "${{ steps.sync.outcome }}"
    assert step["env"]["COMMIT_OUTCOME"] == "${{ steps.commit.outcome }}"
    assert "الرفع" in step["run"]


def test_the_manual_sync_runs_the_same_script():
    """مسار واحد للكتابة في الملف: السكربت، مش update_data من غير قاعدة."""
    doc = _workflow(
        Path(__file__).resolve().parent.parent
        / ".github/workflows/manual_sqlite_sync.yml"
    )
    steps = doc["jobs"]["sync-sqlite"]["steps"]
    runs = [s.get("run") or "" for s in steps]
    assert any("sync_sqlite_copy.py" in run for run in runs)
    assert not any("update_data.py" in run for run in runs)
    assert not any("playwright" in run.lower() for run in runs)
    assert doc["jobs"]["sync-sqlite"]["concurrency"]["group"] == "data-commit"
