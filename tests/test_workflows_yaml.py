"""كل ملف workflow لازم يتقرأ كـ YAML صحيح: غلطة واحدة بتوقف الـ workflow كله على GitHub (زي db_backup قبل كده)."""

import glob
import os
import re
import shutil
import subprocess
import sys

import pytest

yaml = pytest.importorskip("yaml")

ROOT = os.path.join(os.path.dirname(__file__), "..")
FILES = sorted(glob.glob(os.path.join(ROOT, ".github", "workflows", "*.y*ml")))


def test_there_are_workflow_files():
    assert FILES


@pytest.mark.parametrize("path", FILES, ids=[os.path.basename(p) for p in FILES])
def test_workflow_is_valid_yaml_with_jobs_and_steps(path):
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)  # أي colon أو indent غلط هنا بيفشل
    assert isinstance(doc, dict) and doc.get("jobs")
    # YAML 1.1 بيقرأ "on" كـ True، فبنقبل المفتاحين
    assert doc.get("on", doc.get(True)), "workflow without a trigger"
    for name, job in doc["jobs"].items():
        for step in job.get("steps", []):
            assert "run" in step or "uses" in step, f"{name}: step without run/uses"
            if "run" in step:
                assert isinstance(step["run"], str)


# ---------------------------------------------------------------------------
# الـcheckout المختصر (sparse-checkout): القايمة لازم تغطي كل موديول محلي
# السكربت بيستورده وقت الاستيراد، مش الملفات اللي بنقراها في التشغيل بس.
#
# 2026-12-19: f55e293 ضاف `import alert_fanout` لـ scripts/ledger_maturity_alert.py
# وقايمة ledger_alerts.yml ما اتغيرتش. الملف موجود في الريبو، والتشغيلة #83 وقعت
# على الـrunner بـ ModuleNotFoundError: No module named 'alert_fanout'.
# ledger_alerts بقى checkout كامل بعد كده، فمبقاش ليه قايمة تتنسى.
#
# الاختبار ده بيحرس القوايم اللي فضلت: بيبني فولدر فيه الملفات اللي القايمة
# بتجيبها بس، ويستورد السكربت من جواه زي ما الـrunner بيعمل. أي موديول ناقص
# بيفشل هنا، مش في تشغيلة حمرا بعد الدفع. الاستيراد الكسول (جوه دالة، زي
# sync_sqlite_copy) مش داخل الحساب عن قصد: ده مسار ليه بديل في الكود.
# ---------------------------------------------------------------------------

CHECKOUT = "actions/checkout"
PY_SCRIPT = re.compile(r"python3?\s+((?:[\w.-]+/)*[\w.-]+\.py)\b")
PROBE = (
    "import importlib.util, sys\n"
    "spec = importlib.util.spec_from_file_location('probe_entry', sys.argv[1])\n"
    "mod = importlib.util.module_from_spec(spec)\n"
    "sys.modules['probe_entry'] = mod\n"
    "spec.loader.exec_module(mod)\n"
)


def _sparse_entries(job):
    """ملفات الـcheckout المختصر للوظيفة، أو None لو فيها checkout كامل (كل حاجة موجودة)."""
    entries = []
    for step in job.get("steps", []):
        if CHECKOUT not in str(step.get("uses", "")):
            continue
        sparse = (step.get("with") or {}).get("sparse-checkout")
        if not isinstance(sparse, str):
            return None
        entries.extend(line.strip() for line in sparse.splitlines() if line.strip())
    return entries or None


def _python_scripts(job):
    """سكربتات بايثون اللي الوظيفة بتشغّلها بأمر مباشر (مش `python -m` ولا `-c`)."""
    found = []
    for step in job.get("steps", []):
        run = step.get("run")
        if not isinstance(run, str):
            continue
        for match in PY_SCRIPT.finditer(run):
            if match.group(1) not in found:
                found.append(match.group(1))
    return found


def _sparse_cases():
    cases = []
    for path in FILES:
        with open(path, encoding="utf-8") as f:
            try:
                doc = yaml.safe_load(f) or {}
            except yaml.YAMLError:
                continue  # الـYAML الغلط ليه اختباره فوق
        for job_name, job in (doc.get("jobs") or {}).items():
            entries = _sparse_entries(job)
            scripts = _python_scripts(job)
            if entries and scripts:
                cases.append((os.path.basename(path), job_name, entries, scripts))
    return cases


CASES = _sparse_cases()


def test_the_sparse_checkout_guard_still_covers_something():
    assert CASES, "مفيش وظيفة بتشغّل بايثون من checkout مختصر: اتغير شكل الـworkflows؟"


@pytest.mark.parametrize(
    "workflow, job_name, entries, scripts",
    CASES,
    ids=[f"{w}:{j}" for w, j, _, _ in CASES],
)
def test_python_entry_points_import_from_their_sparse_checkout(
    workflow, job_name, entries, scripts, tmp_path
):
    for entry in entries:
        source = os.path.join(ROOT, entry)
        target = os.path.join(tmp_path, entry)
        if os.path.isdir(source):
            shutil.copytree(source, target, dirs_exist_ok=True)
        elif os.path.isfile(source):
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copy2(source, target)
        else:
            pytest.fail(
                f"{workflow}:{job_name}: sparse-checkout بيطلب {entry!r} ومش موجود في الريبو"
            )

    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    for script in scripts:
        target = os.path.join(tmp_path, script)
        assert os.path.isfile(
            target
        ), f"{workflow}:{job_name}: بيشغّل {script} وهو مش في قايمة الـsparse-checkout"
        result = subprocess.run(
            [sys.executable, "-c", PROBE, target],
            cwd=str(tmp_path),
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        assert result.returncode == 0, (
            f"{workflow}:{job_name}: استيراد {script} من الـcheckout المختصر بيفشل.\n"
            f"{result.stderr.strip()}"
        )
