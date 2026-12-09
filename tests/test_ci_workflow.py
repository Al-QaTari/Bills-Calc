"""فحص إعداد الـ CI: قاعدة PostgreSQL 17 حقيقية، pg_dump 17 على الـ PATH،
واختبارات النسخ الاحتياطي بتفشل بدل ما تتخطى لما pg_dump يبقى قديم."""

import os

import yaml

ROOT = os.path.join(os.path.dirname(__file__), "..")


def _wf(name):
    with open(os.path.join(ROOT, ".github", "workflows", name), encoding="utf-8") as f:
        return yaml.safe_load(f)


def _job():
    return _wf("quality_check.yml")["jobs"]["build-and-test"]


def _run_text():
    return "\n".join(s.get("run", "") for s in _job()["steps"])


def test_quality_check_runs_against_a_real_postgres_17():
    job = _job()
    image = job["services"]["postgres"]["image"]
    assert image.startswith("postgres:17@sha256:"), image  # مثبّت بالـ digest
    uri = job["env"]["POSTGRES_URI"]
    # قاعدة محلية بس: اختبارات الملء بتمسح جداول وممنوع تشتغل على Neon
    assert "127.0.0.1" in uri and ":5432" in uri


def test_quality_check_installs_pg_dump_17_and_puts_it_first_on_the_path():
    text = _run_text()
    assert "postgresql-client-17" in text
    assert "/usr/lib/postgresql/17/bin" in text
    assert '"$GITHUB_PATH"' in text


def test_quality_check_still_lints_and_checks_formatting():
    text = _run_text()
    assert "pytest" in text and "ruff check ." in text and "black --check" in text


def test_backup_tests_fail_instead_of_skipping_when_pg_dump_is_old():
    src = open(
        os.path.join(ROOT, "tests", "test_storage_safeguards.py"), encoding="utf-8"
    ).read()
    assert "pg_dump 17+ needed" not in src
    # التعريف + النداء في كل اختبار محتاج pg_dump (٣ اختبارات)
    assert src.count("_require_backup_toolchain") == 4
    helper = src.split("def _require_backup_toolchain")[1]
    assert "pytest.fail(" in helper and "pytest.skip(" not in helper


def test_restore_verify_proposal_is_not_committed():
    # الاقتراح بيتسلّم كملف منفصل لحد ما يتوافق عليه، مش workflow شغال
    d = os.path.join(ROOT, ".github", "workflows")
    assert not [n for n in os.listdir(d) if "restore" in n]
