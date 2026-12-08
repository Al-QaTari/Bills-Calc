"""Self-hosted Cairo: the files exist, are real woff2, and the CSS points at them."""

import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FONT_DIR = os.path.join(ROOT, "static", "fonts")
FILES = ("Cairo-arabic.woff2", "Cairo-latin.woff2")


def _css():
    with open(os.path.join(ROOT, "css", "polish.css"), encoding="utf-8") as f:
        return f.read()


def test_font_files_are_woff2():
    for name in FILES:
        path = os.path.join(FONT_DIR, name)
        assert os.path.isfile(path), name
        with open(path, "rb") as f:
            assert f.read(4) == b"wOF2", name


def test_license_is_shipped():
    path = os.path.join(FONT_DIR, "OFL.txt")
    with open(path, encoding="utf-8") as f:
        assert "SIL OPEN FONT LICENSE" in f.read().upper()


def test_css_points_to_every_file():
    css = _css()
    for name in FILES:
        assert f"/app/static/fonts/{name}" in css
    main = re.search(r"--font-family-main:\s*([^;]+);", css).group(1)
    assert main.index('"CairoLocal"') < main.index('"Cairo"')


def test_no_external_font_is_requested_any_more():
    """الخط محلي، فأي @import أو رابط لجوجل بيرجّع الطلب اللي الاستضافة المحلية شالته."""
    for name in os.listdir(os.path.join(ROOT, "css")):
        if not name.endswith(".css"):
            continue
        with open(os.path.join(ROOT, "css", name), encoding="utf-8") as f:
            css = f.read()
        assert "fonts.googleapis.com" not in css, name
        # إيموجي Noto من gstatic قرار منفصل ومش ضمن النطاق، الممنوع هو Cairo من برة
        assert not re.search(r"fonts\.gstatic\.com[^\"')\s]*Cairo", css), name
        assert "@import url(http" not in css, name


def test_static_serving_is_enabled():
    with open(os.path.join(ROOT, ".streamlit", "config.toml"), encoding="utf-8") as f:
        text = f.read()
    assert re.search(r"enableStaticServing\s*=\s*true", text)


def test_font_display_is_swap_so_text_never_hides():
    css = _css()
    assert "font-display: block" not in css
    assert css.count("font-display: swap") >= 2
