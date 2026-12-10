"""Tests for the dead-code cleanup: what was removed was not needed, and
everything that must stay still works."""

import ast
import glob
import importlib
import os
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent

SOURCES = [
    p
    for p in glob.glob(str(ROOT / "**" / "*.py"), recursive=True)
    if "/tests/" not in p and "/.venv/" not in p and "/venv/" not in p
]
ALL_PY = SOURCES + glob.glob(str(ROOT / "tests" / "*.py"))
LOCAL_MODULES = {os.path.relpath(p, ROOT)[:-3].replace(os.sep, ".") for p in SOURCES}

REMOVED_NAMES = [
    "get_data_source",
    "_calculate_data_hash",
    "fetch_and_update_data",
    "get_data_hash_for_date",
    "_run_query_in_background",
    "clean_old_records",
    "vacuum_database",
    "handle_streamlit_errors",
    "safe_streamlit_call",
    "log_application_state",
    "render_session_timer",
    "render_alert_result",
    "_money",
    "use_latest_auction_data",
    "render_date_cards",
    "connect_auction_data_with_calculators",
    "get_yield_for_tenor",
    "get_db_manager_with_info",
    "custody_monthly",
    "get_streamlit_theme_type",
    "invalidate_pattern",
    "SCRAPER_RETRIES",
    "SCRAPER_RETRY_DELAY_SECONDS",
    "INITIAL_DATA",
    "PRIMARY_CALCULATOR_TITLE",
    "SECONDARY_CALCULATOR_TITLE",
    "HELP_TITLE",
    "CSS_FILE_PATH",
]


def _read(p):
    return Path(p).read_text(encoding="utf-8")


def test_removed_names_are_not_referenced_anywhere():
    """Nothing (code, tests, workflows, docs) refers to a removed name."""
    pattern = re.compile(r"\b(%s)\b" % "|".join(map(re.escape, REMOVED_NAMES)))
    this_file = Path(__file__).resolve()
    hits = []
    files = ALL_PY + glob.glob(str(ROOT / ".github" / "**" / "*.yml"), recursive=True)
    files += [str(ROOT / "README.md")]
    for f in files:
        if Path(f).resolve() == this_file:
            continue
        for i, line in enumerate(_read(f).splitlines(), 1):
            m = pattern.search(line)
            if m:
                hits.append((os.path.relpath(f, ROOT), i, m.group(1)))
    assert hits == []


def test_removed_files_are_gone_and_not_referenced():
    for rel in ("clean_db.py", "scripts/fake_telegram_server_test.py"):
        assert not (ROOT / rel).exists()
    for f in glob.glob(str(ROOT / ".github" / "**" / "*.yml"), recursive=True):
        text = _read(f)
        assert "clean_db" not in text and "fake_telegram" not in text
    assert "clean_db" not in _read(ROOT / "README.md")
    assert "fake_telegram" not in _read(ROOT / "README.md")


@pytest.mark.parametrize("module", sorted(LOCAL_MODULES))
def test_every_local_module_imports(module):
    importlib.import_module(module)


def test_every_from_import_of_local_module_resolves():
    """Catches a name that only worked because another module re-exported it."""
    bad = []
    for f in ALL_PY:
        tree = ast.parse(_read(f))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.ImportFrom)
                and node.level == 0
                and node.module in LOCAL_MODULES
            ):
                mod = importlib.import_module(node.module)
                for alias in node.names:
                    full = f"{node.module}.{alias.name}"
                    if not hasattr(mod, alias.name) and full not in LOCAL_MODULES:
                        bad.append((os.path.relpath(f, ROOT), node.module, alias.name))
    assert bad == []


def test_requirements_dropped_unused_libraries():
    req = _read(ROOT / "requirements.txt").lower()
    assert "nest_asyncio" not in req and "nest-asyncio" not in req
    assert "pytest-mock" not in req
    imported = set()
    for f in ALL_PY:
        for node in ast.walk(ast.parse(_read(f))):
            if isinstance(node, ast.Import):
                imported |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
    assert "nest_asyncio" not in imported
    assert "pytest_mock" not in imported
    for f in ALL_PY:
        for sig in re.findall(r"def test_\w+\(([^)]*)\)", _read(f)):
            assert "mocker" not in [a.strip() for a in sig.split(",")], f


def test_the_commit_message_helper_is_gone_with_its_only_caller():
    """scripts/latest_session.py اتشال مع خطوة الكوميت اللي كانت بتستخدمه.

    الكاتب الوحيد للملف بقى وظيفة sqlite-sync، وهي بتطبع أحدث جلسة بنفسها.
    """
    assert not (ROOT / "scripts" / "latest_session.py").exists()
    assert not [p for p in SOURCES if "import latest_session" in _read(p)]


def test_sqlite_temp_files_not_tracked_and_ignored():
    gi = _read(ROOT / ".gitignore")
    assert "*.db-shm" in gi and "*.db-wal" in gi
    assert (ROOT / "data" / "cbe_historical_data.db").exists()


def _css_class_tokens(css):
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    selectors = " ".join(re.findall(r"([^{}@;]+)\{", css))
    selectors = re.sub(r"\[[^\]]*\]|\"[^\"]*\"|'[^']*'|\d+\.\d+", "", selectors)
    return set(re.findall(r"\.([A-Za-z_][\w-]*)", selectors))


def test_no_dead_css_classes_left():
    """Every custom class in the CSS is produced by the Python code
    (Streamlit's own classes are ignored)."""
    py_text = "".join(_read(p) for p in SOURCES)
    # Streamlit's own classes: st-something, stCamelCase, emotion hashes
    streamlit_class = re.compile(r"^(?:st[-A-Z0-9]|css-|e1)")
    ignore_exact = {"block-container"}  # Streamlit's own container class
    dead = []
    for css_file in glob.glob(str(ROOT / "css" / "*.css")):
        for token in _css_class_tokens(_read(css_file)):
            if streamlit_class.match(token) or token in ignore_exact:
                continue
            if token.startswith("tenor-card--"):
                # built in ui/home_page.py as f"tenor-card--{color_name}"
                assert token.rsplit("--", 1)[1] in py_text
                continue
            if token not in py_text:
                dead.append((os.path.basename(css_file), token))
    assert dead == []


def test_css_files_are_balanced_and_loaded_by_the_app():
    for css_file in glob.glob(str(ROOT / "css" / "*.css")):
        css = _read(css_file)
        assert css.count("{") == css.count("}"), css_file
    assert (ROOT / "css" / "styles.css").exists()
    utils_src = _read(ROOT / "utils.py")
    app_src = _read(ROOT / "app.py")
    assert "light.css" in utils_src and "polish.css" in utils_src
    assert "styles.css" in app_src


def test_cache_still_degrades_without_redis():
    from enhanced_cache import EnhancedCache

    cache = EnhancedCache(redis_client=None, key_prefix="t")
    assert cache.get("k") is None
    assert cache.invalidate("k") is False
    assert cache.exists("k") is False
    assert not hasattr(cache, "invalidate_pattern")


def test_pydantic_holding_days_validator_still_active():
    """The field validator in SecondarySaleInput looked unused to a scanner but is live."""
    from pydantic import ValidationError

    from treasury_core.models import SecondarySaleInput

    ok = {
        "face_value": 100000.0,
        "original_yield": 20.0,
        "original_tenor": 182,
        "holding_days": 90,
        "secondary_yield": 21.0,
        "tax_rate": 20.0,
    }
    assert SecondarySaleInput(**ok).holding_days == 90
    bad = dict(ok, holding_days=182)
    with pytest.raises(ValidationError):
        SecondarySaleInput(**bad)


def test_whole_app_boots_and_renders_without_exceptions():
    """Run app.py end to end in Streamlit's headless test runner."""
    from streamlit.testing.v1 import AppTest

    at = AppTest.from_file(str(ROOT / "app.py"), default_timeout=90)
    at.run()
    assert not at.exception, [e.value for e in at.exception]


def _strip_css_comments(css):
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


def test_css_has_no_unused_variables_or_keyframes():
    py_text = "".join(_read(p) for p in SOURCES)
    css_all = ""
    defined, used, kf_defined, kf_used = set(), set(), set(), set()
    for css_file in glob.glob(str(ROOT / "css" / "*.css")):
        css = _strip_css_comments(_read(css_file))
        css_all += css
        defined |= set(re.findall(r"(--[\w-]+)\s*:", css))
        used |= set(re.findall(r"var\((--[\w-]+)", css))
        kf_defined |= set(re.findall(r"@keyframes\s+([\w-]+)", css))
        for value in re.findall(r"animation(?:-name)?\s*:\s*([^;}]+)", css):
            kf_used |= set(re.findall(r"[A-Za-z][\w-]*", value))
    assert sorted(v for v in defined if v not in used and v not in py_text) == []
    assert sorted(k for k in kf_defined if k not in kf_used) == []


def test_css_has_no_overridden_or_duplicate_declarations():
    """Same selector, same property, same media context: only the last one wins,
    so an earlier copy is dead weight."""
    seen = {}
    dups = []
    for css_file in glob.glob(str(ROOT / "css" / "*.css")):
        css = _strip_css_comments(_read(css_file))
        stack, start = [], 0
        for i, ch in enumerate(css):
            if ch == "{":
                stack.append(css[start:i].strip())
                start = i + 1
            elif ch in ";}":
                seg = css[start:i]
                if (
                    seg.strip()
                    and ":" in seg
                    and stack
                    and not any(
                        x.startswith(("@keyframes", "@font-face")) for x in stack
                    )
                ):
                    prop = seg.split(":", 1)[0].strip()
                    key = (css_file, tuple(stack), prop)
                    if key in seen:
                        dups.append((os.path.basename(css_file), stack[-1][:40], prop))
                    seen[key] = True
                start = i + 1
                if ch == "}" and stack:
                    stack.pop()
    assert dups == []


def test_no_changelog_style_comments_left():
    markers = ("تم التعديل", "بداية التعديل", "نهاية التعديل", "الكود الجديد")
    this_file = Path(__file__).resolve()
    hits = []
    for f in ALL_PY + glob.glob(str(ROOT / ".github" / "**" / "*.yml"), recursive=True):
        if Path(f).resolve() == this_file:
            continue
        for i, line in enumerate(_read(f).splitlines(), 1):
            if any(m in line for m in markers):
                hits.append((os.path.relpath(f, ROOT), i))
    assert hits == []
