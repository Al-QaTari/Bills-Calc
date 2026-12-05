"""كل ملف workflow لازم يتقرأ كـ YAML صحيح: غلطة واحدة بتوقف الـ workflow كله على GitHub (زي db_backup قبل كده)."""

import glob
import os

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
