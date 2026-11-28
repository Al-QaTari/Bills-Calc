"""
Utility functions for the Treasury Bills Calculator application.
وظائف مساعدة لتطبيق حاسبة أذون الخزانة.
"""

import os
import logging
from typing import Optional
import pandas as pd
import streamlit as st
import constants as C

logger = logging.getLogger(__name__)


def prepare_arabic_text(text: str) -> str:
    """
    Prepare Arabic text for display.

    Args:
        text: The text to prepare

    Returns:
        Prepared text string
    """
    try:
        return str(text)
    except Exception:
        logger.error(f"Could not convert text to string: {text}", exc_info=True)
        return ""


def load_css(file_path: str) -> None:
    """
    Load CSS file and inject it into Streamlit.

    Args:
        file_path: Path to the CSS file
    """
    if os.path.exists(file_path):
        logger.debug(f"Loading CSS from {file_path}")
        with open(file_path, encoding="utf-8") as f:
            st.markdown(f"<style>{f.read()}</style>", unsafe_allow_html=True)
    else:
        logger.warning(f"CSS file not found at path: {file_path}")


LIGHT_THEME_ATTR = "data-app-theme"

# يقرأ لون خلفية Streamlit الفعلي (مش إعداد الجهاز) ويكتب data-app-theme على <html>.
# السبب: st.context.theme.type وإعداد الجهاز ممكن يختلفوا عن الثيم اللي Streamlit
# بيرسمه فعلاً (مثلاً لو المستخدم اختار Light من Settings والجهاز Dark)، وده كان
# بيخلط ألوان فاتحة وغامقة.
_THEME_SYNC_JS = """
(function () {
  if (window.__bcThemeSync) { window.__bcThemeSync(); return; }
  function apply() {
    var app = document.querySelector('.stApp');
    if (!app) { return; }
    var m = getComputedStyle(app).backgroundColor.match(/[\\d.]+/g);
    if (!m) { return; }
    var lum = 0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2];
    document.documentElement.setAttribute('data-app-theme', lum > 140 ? 'light' : 'dark');
  }
  window.__bcThemeSync = apply;
  apply();
  var obs = new MutationObserver(apply);
  obs.observe(document.documentElement, {attributes: true, attributeFilter: ['class', 'style']});
  var app = document.querySelector('.stApp');
  if (app) { obs.observe(app, {attributes: true, attributeFilter: ['class', 'style']}); }
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { setTimeout(apply, 50); });
  }
  setInterval(apply, 1000);
})();
"""


def scope_css_to_light_theme(css: str) -> str:
    """
    Prefix every rule in a simple stylesheet (no @media / @keyframes blocks) with
    html[data-app-theme="light"], so the rules only apply when the page is really light.
    ':root' becomes the html element itself.
    """
    import re

    prefix = f'html[{LIGHT_THEME_ATTR}="light"]'
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    out = []
    for block in re.finditer(r"([^{}]+)\{([^{}]*)\}", css):
        selectors, body = block.group(1).strip(), block.group(2)
        if not selectors or selectors.startswith("@"):
            continue
        scoped = []
        for sel in selectors.split(","):
            sel = sel.strip()
            if not sel:
                continue
            if sel == ":root":
                scoped.append(prefix)
            else:
                scoped.append(f"{prefix} {sel}")
        out.append(f"{', '.join(scoped)} {{{body}}}")
    return "\n".join(out)


def load_light_theme_css(css_dir: str) -> None:
    """
    Inject css/light.css scoped to html[data-app-theme="light"].

    Dark stays the base look from styles.css. The attribute is set in the browser
    from the real Streamlit background color, so the light rules apply exactly when
    the page is light, whatever the device setting or st.context.theme says.
    """
    light_path = os.path.join(css_dir, "light.css")
    if not os.path.exists(light_path):
        logger.warning(f"Light theme CSS not found at path: {light_path}")
        return
    with open(light_path, encoding="utf-8") as f:
        css = scope_css_to_light_theme(f.read())
    st.markdown(f"<style>{css}</style>", unsafe_allow_html=True)
    st.html(f"<script>{_THEME_SYNC_JS}</script>", unsafe_allow_javascript=True)


def load_polish_css(css_dir: str) -> None:
    """Inject css/polish.css (rounded corners, hover/click motion, glow, emoji font)."""
    polish_path = os.path.join(css_dir, "polish.css")
    if not os.path.exists(polish_path):
        logger.warning(f"Polish CSS not found at path: {polish_path}")
        return
    with open(polish_path, encoding="utf-8") as f:
        st.markdown(f"<style>{f.read()}</style>", unsafe_allow_html=True)


# مدة عرض رسالة الحالة قبل ما تختفي لوحدها (بالثواني)
AUTO_DISMISS_SECONDS = 15

_AUTO_DISMISS_JS = """
(function () {
  if (window.__bcAutoDismiss) { return; }
  window.__bcAutoDismiss = true;
  var MS = %d * 1000;

  function isActionable(el) {
    return !!(el.querySelector('[data-testid="stAlertContentError"]') ||
              el.querySelector('[data-testid="stException"]'));
  }

  function collapse(el) {
    var h = el.getBoundingClientRect().height;
    el.style.maxHeight = h + 'px';
    void el.offsetHeight;
    el.classList.add('bc-autohide');
  }

  // الرسائل اللي بتظهر من غير ضغطة زرار (زي صناديق الشرح الثابتة) مبتتلمسش
  window.__bcLastAction = 0;
  document.addEventListener('pointerdown', function (e) {
    if (e.target && e.target.closest && e.target.closest('button')) {
      window.__bcLastAction = Date.now();
    }
  }, true);

  function fromAction() {
    return Date.now() - window.__bcLastAction < 2500;
  }

  function watch(el) {
    var txt = (el.innerText || '').trim();
    if (el.__bcText === txt) { return; }
    el.__bcText = txt;
    clearTimeout(el.__bcTimer);
    el.classList.remove('bc-autohide');
    el.style.maxHeight = '';
    if (isActionable(el) || !fromAction()) { return; }
    el.__bcTimer = setTimeout(function () { collapse(el); }, MS);
  }

  function scan(root) {
    if (!root || !root.querySelectorAll) { return; }
    var list = root.querySelectorAll('[data-testid="stAlert"]');
    for (var i = 0; i < list.length; i++) { watch(list[i]); }
  }

  new MutationObserver(function (muts) {
    for (var i = 0; i < muts.length; i++) {
      var nodes = muts[i].addedNodes;
      for (var j = 0; j < nodes.length; j++) {
        var n = nodes[j];
        if (n.nodeType === 1) {
          if (n.matches && n.matches('[data-testid="stAlert"]')) { watch(n); }
          scan(n);
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });

  scan(document.body);
  setInterval(function () { scan(document.body); }, 1000);
})();
""" % AUTO_DISMISS_SECONDS


def load_auto_dismiss_script() -> None:
    """رسائل النجاح/المعلومات تختفي لوحدها بعد AUTO_DISMISS_SECONDS.

    من غير rerun: مفيش تعتيم ومفيش قفزة في الصفحة، والرسائل اللي محتاجة
    تصرف (error) بتفضل زي ما هي.
    """
    try:
        st.html(f"<script>{_AUTO_DISMISS_JS}</script>", unsafe_allow_javascript=True)
    except Exception as e:  # noqa: BLE001
        logger.warning(f"Auto-dismiss script skipped: {e}")


def setup_logging(level: int = logging.INFO) -> None:
    """
    Setup logging configuration.

    Args:
        level: Logging level
    """
    if not logging.getLogger().handlers:
        logging.basicConfig(
            level=level,
            format="%(asctime)s - %(name)s - %(levelname)s - %(message)s",
            datefmt="%Y-%m-%d %H:%M:%S",
            handlers=[logging.StreamHandler()],
        )
        logger.info("Logging configured successfully.")


def format_currency(value: Optional[float], currency_symbol: str = "جنيه") -> str:
    """
    Format a numeric value as currency.

    Args:
        value: The numeric value to format
        currency_symbol: Currency symbol to append

    Returns:
        Formatted currency string
    """
    if value is None:
        logger.debug("Formatting a None value to default currency string.")
        return f"- {prepare_arabic_text(currency_symbol)}"

    try:
        sign = "-" if value < 0 else ""
        return f"{sign}{abs(value):,.2f} {prepare_arabic_text(currency_symbol)}"
    except (ValueError, TypeError):
        logger.error(f"Could not format value '{value}' as currency.", exc_info=True)
        return str(value)


def validate_face_value(value) -> Optional[str]:
    """Return an Arabic error message if value is not a valid T-bill amount.

    A valid amount is at least C.MIN_T_BILL_AMOUNT and an exact multiple of
    C.T_BILL_AMOUNT_STEP (25,000 EGP). Returns None when the amount is valid.
    """
    from decimal import Decimal, InvalidOperation

    try:
        amount = Decimal(str(value))
        step = Decimal(str(C.T_BILL_AMOUNT_STEP))
        minimum = Decimal(str(C.MIN_T_BILL_AMOUNT))
    except (InvalidOperation, TypeError, ValueError):
        return "القيمة الاسمية غير صحيحة."
    if not amount.is_finite():
        return "القيمة الاسمية غير صحيحة."
    if amount < minimum:
        return f"أقل قيمة اسمية هي {int(minimum):,} جنيه."
    if amount % step != 0:
        return f"القيمة الاسمية لازم تكون من مضاعفات {int(step):,} جنيه (مثل 25,000 أو 50,000 أو 75,000)."
    return None


TABLE_TEXT_COLOR = "#0f172a"
TABLE_EMPTY_TEXT = "—"


def _table_cell_text(value):
    """نفس شكل الأرقام اللي Streamlit بيعرضه (لحد 4 كسور، من غير أصفار زيادة)."""
    if isinstance(value, float):
        if value != value:  # NaN
            return TABLE_EMPTY_TEXT
        if value.is_integer():
            return str(int(value))
        return f"{value:.4f}".rstrip("0").rstrip(".")
    if value is None:
        return TABLE_EMPTY_TEXT
    return str(value)


def style_table_text(df):
    """
    نص الجداول أغمق في الوضع الفاتح، والخانات الفاضية تظهر "—" بدل None.

    Streamlit بيرسم الجداول على canvas، فـ CSS مش بيغير لون النص. الـ Styler هو
    الطريقة الوحيدة. المقاس والترتيب والأرقام زي ما هي. في الوضع الداكن بنرجع
    الجدول زي ما هو (من غير Styler).
    """
    theme_type = None
    try:
        theme = st.context.theme
        theme_type = theme.get("type") if hasattr(theme, "get") else None
    except Exception:  # noqa: BLE001  (مفيش سياق: نفترض الفاتح)
        theme_type = None
    shown = df.copy()
    for col in shown.columns:
        if shown[col].isna().any():
            # Streamlit بيرسم الخانة الفاضية "None" بلون باهت ومبيسمعش الـ Styler،
            # فبنحولها لنص "—" (العمود ده بس).
            shown[col] = [
                TABLE_EMPTY_TEXT if pd.isna(v) else _table_cell_text(v)
                for v in shown[col]
            ]
    if theme_type == "dark":
        return shown
    styler = shown.style.set_properties(**{"color": TABLE_TEXT_COLOR})
    float_cols = [c for c in shown.columns if pd.api.types.is_float_dtype(shown[c])]
    if float_cols:
        # الـ Styler بيعرض 6 كسور؛ بنرجّع نفس عرض Streamlit (4 كسور من غير أصفار).
        styler = styler.format(_table_cell_text, subset=float_cols)
    return styler
