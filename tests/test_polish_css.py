"""Static checks for css/polish.css and css/light.css (the polished look)."""

import os
import re

CSS_DIR = os.path.join(os.path.dirname(os.path.dirname(__file__)), "css")


def _read(name):
    with open(os.path.join(CSS_DIR, name), encoding="utf-8") as f:
        return re.sub(r"/\*.*?\*/", "", f.read(), flags=re.DOTALL)


def test_all_css_files_have_balanced_braces_and_parens():
    for name in ("styles.css", "light.css", "polish.css"):
        css = _read(name)
        assert css.count("{") == css.count("}"), name
        assert css.count("(") == css.count(")"), name


def test_every_animation_used_in_polish_has_keyframes():
    all_css = "".join(_read(n) for n in ("styles.css", "light.css", "polish.css"))
    defined = set(re.findall(r"@keyframes\s+([\w-]+)", all_css))
    polish = _read("polish.css")
    names = {
        t
        for decl in re.findall(r"animation\s*:\s*([^;}]+)", polish)
        for t in re.findall(r"[A-Za-z][\w-]*", decl)
        if not re.fullmatch(
            r"ease|ease-in|ease-out|ease-in-out|linear|infinite|alternate|both|"
            r"forwards|backwards|none|normal|reverse|running|paused|s|ms|"
            r"cubic-bezier|steps|var|important|polish-ease",
            t,
        )
    }
    missing = {n for n in names if n not in defined and not n.startswith("-")}
    assert not missing, missing


def test_polish_respects_reduced_motion():
    assert "prefers-reduced-motion" in _read("polish.css")


def test_font_stack_has_fallbacks():
    css = _read("polish.css")
    assert "Cairo" in css
    assert re.search(r"Cairo[^;]*sans-serif", css)


def test_light_theme_redefines_the_palette_tokens():
    """الوضع الفاتح بيعرّف نفس متغيّرات الألوان اللي التصميم بيعتمد عليها."""
    light = _read("light.css")
    for token in ("--color-primary", "--color-secondary", "--color-accent"):
        assert re.search(rf"{token}\s*:", light), token
    assert "--text-primary" in light


def test_english_enter_hint_is_hidden():
    css = _read("styles.css")
    assert re.search(r'\[data-testid="InputInstructions"\]\s*\{\s*display:\s*none', css)


def test_headline_card_and_filter_chip_rules_exist():
    css = _read("styles.css")
    for color in ("#fbbf24", "#22d3ee", "#a78bfa", "#f472b6"):
        assert color in css


def test_mobile_tap_targets_are_at_least_44px():
    css = _read("styles.css")
    # قواعد اللمس كلها في بلوك الموبايل (ممكن يكون فيه أكتر من بلوك)
    assert css.count("min-height: 44px") >= 4
    assert "@media (max-width: 768px)" in css
    assert "min-height: 44px" in css.split(".st-key-update_button_real")[1]


def test_marquee_edge_fade_mask():
    css = _read("styles.css")
    assert "mask-image" in css and ".bc-mq" in css


def test_disabled_button_is_visibly_muted():
    css = _read("polish.css")
    assert "linear-gradient(135deg, #1f2937 0%, #374151 100%)" in css
    assert "grayscale(1) brightness(.85)" in css
    assert "cursor: not-allowed" in css
