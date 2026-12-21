"""١٠ و١١ و١٣ من تدقيق الواجهة: شريط الحالة، تكرار الأجل، الفاصل.

البنود دي في CSS/HTML، فالتأكيد هنا على المصدر نفسه: مفيش متصفح ولا streamlit
في البيئة اللي بتشغّل الاختبارات دي. البند ١٢ (عرض الرأس) لسه مفتوح.
"""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def test_10_the_strip_fades_wider_so_a_word_is_not_cut():
    css = (ROOT / "css" / "polish.css").read_text(encoding="utf-8")
    assert "width:52px" in css
    assert "width:28px" not in css


def test_11_the_tenor_is_stated_once_per_card():
    page = (ROOT / "ui" / "home_page.py").read_text(encoding="utf-8")
    # البطاقة ما بقتش تكتب «أجل ١٨٢ يومًا»؛ البادج فوقها هو اللي بيقول المدة.
    assert "tenor-card-label" not in page
    # والبادج لسه بيقول الشهور والأيام.
    assert "months_label(t)" in page and 'counted(t, "day")' in page


def test_13_the_divider_takes_a_third_of_what_it_did():
    css = (ROOT / "css" / "styles.css").read_text(encoding="utf-8")
    at = css.index(".section-divider")
    block = css[at : at + 400]
    assert "margin: 0.9rem 0;" in block
    assert "margin: 3rem 0;" not in block
    icon = css[css.index(".divider-icon") :][:300]
    assert "font-size: 1.05rem;" in icon


def test_12_the_hero_sits_in_the_same_column_as_the_cards():
    css = (ROOT / "css" / "styles.css").read_text(encoding="utf-8")
    windows = [
        css[i : i + 900]
        for i in range(len(css))
        if css.startswith(".light-hero-card", i)
    ]
    assert any(
        "max-width: 980px;" in w and "margin: 0.8rem auto" in w for w in windows
    ), "البطاقة الرئيسية لسه بعرض البلوك كله"
    # والعمود اللي تحته: نفس العرض، وكلاهما في النص.
    for selector in (".auction-title-container {", ".tenor-cards-container { /*"):
        block = css[css.index(selector) :][:400]
        assert "max-width: 980px;" in block, selector
