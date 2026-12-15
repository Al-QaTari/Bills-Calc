"""فحص إعداد الـ CI: قاعدة PostgreSQL 17 حقيقية، pg_dump 17 على الـ PATH،
واختبارات النسخ الاحتياطي بتفشل بدل ما تتخطى لما pg_dump يبقى قديم."""

import os
from pathlib import Path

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


def test_backup_workflow_installs_postgres_server_for_restore_verification():
    wf = _wf("db_backup.yml")
    job = wf["jobs"]["backup"]
    install = next(
        s["run"] for s in job["steps"] if s.get("name") == "Install pg client 18"
    )
    assert "postgresql-18 postgresql-client-18" in install
    assert "/usr/lib/postgresql/18/bin" in install
    assert job["timeout-minutes"] >= 30


def test_backup_script_verifies_every_table_before_push():
    sh = Path(ROOT, "scripts", "db_backup.sh").read_text(encoding="utf-8")
    assert "pg_export_snapshot()" in sh and '--snapshot="$SNAPSHOT_ID"' in sh
    assert "pg_class" in sh and "c.relkind IN ('r','p','m')" in sh
    assert "encode(convert_to(row_to_json(t)::text,'UTF8'),'base64')" in sh
    assert "schema_digest" in sh and "sha256sum" in sh
    assert "FAIL restored backup does not match source row-for-row" in sh
    assert sh.index('cmp -s "$W/source.tsv" "$W/restored.tsv"') < sh.index(
        "git push -q origin HEAD"
    )
