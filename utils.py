"""
Utility functions for the Treasury Bills Calculator application.
وظائف مساعدة لتطبيق حاسبة أذون الخزانة.
"""

import hashlib
import html
import logging
import os
import time
from typing import Optional

import pandas as pd
import streamlit as st

import constants as C

logger = logging.getLogger(__name__)


# =============================================================================
# تنسيق عربي موحّد: العدد والمعدود، والتاريخ، والأرقام
# دوال نقيّة: مفيش قراءة من أي مكان ومفيش Streamlit جواها، فاستخدامها في أي شاشة
# آمن وسريع (حسابات نصية بس، من غير أي I/O).
# =============================================================================
_AR_COUNTED = {
    "day": ("يوم", "يومين", "أيام", "يومًا"),
    "month": ("شهر", "شهرين", "أشهر", "شهرًا"),
    "year": ("سنة", "سنتين", "سنوات", "سنة"),
    "hour": ("ساعة", "ساعتين", "ساعات", "ساعة"),
    "minute": ("دقيقة", "دقيقتين", "دقائق", "دقيقة"),
    "bill": ("إذن", "إذنين", "أذون", "إذنًا"),
    "attempt": ("محاولة", "محاولتين", "محاولات", "محاولة"),
    "alert": ("تنبيه", "تنبيهين", "تنبيهات", "تنبيهًا"),
}


def counted(
    number, unit: str, with_number: bool = True, zero: Optional[str] = None
) -> str:
    """العدد والمعدود بالفصحى: «3 أيام»، «182 يومًا»، «أذون».

    القاعدة على آخر خانتين (n % 100)، مش على الرقم كله: 1 و2 على صيغتهما،
    و3–10 جمع، و11–99 مفرد منصوب، والباقي صفر أو واحد مفرد («100 يوم»، «101 يوم»)،
    و102 مثنى، و103 جمع. لأن 103 = مئة وثلاثة، والمعدود بيتبع الجزء الأخير.
    عند الصفر: «0» زي ما هو (خانة جدول أو رقم)، إلا لو اتمرر نص بديل في `zero`
    زي «لم يُسجَّل أي إذن» في جملة كاملة.

    الـmodulo ده مقصود - شيله بيخلي «103 أيام» تطلع «103 يومًا»، وده غلط في العربية.
    """
    n = abs(int(number))
    one, two, few, many = _AR_COUNTED[unit]
    if n == 0:
        return zero if zero is not None else "0"
    if n == 1:
        return one if not with_number else f"1 {one}"
    if n == 2:
        return two
    # الصيغة على آخر خانتين: ٣–١٠ جمع، ١١–٩٩ مفرد منصوب، والباقي ٠ أو ١ مفرد
    # («١٠٠ يوم»، «١٠١ يوم»)، و٢ مثنى، و٣–١٠ جمع («١٠٣ أيام»).
    rest = n % 100
    if rest in (0, 1):
        word = one
    elif rest == 2:
        word = two
    elif 3 <= rest <= 10:
        word = few
    else:
        word = many
    return f"{n:,} {word}" if with_number else word


def isolate_ltr(text: str) -> str:
    """عزل نص لاتيني أو أرقام (LRI…PDI) جوه جملة عربية عشان ترتيبه ما ينعكسش."""
    return f"\u2066{text}\u2069"


def format_date(value) -> str:
    """تاريخ بصيغة يوم/شهر/سنة (من غير عزل: اللي بيحطه في جملة عربية يعزله بنفسه)."""
    if value is None:
        return ""
    try:
        return f"{value:%d/%m/%Y}"
    except (TypeError, ValueError):
        return str(value)


def format_time(value) -> str:
    """الساعة بصيغة 12 ساعة مع ص/م."""
    if value is None:
        return ""
    hour12 = value.hour % 12 or 12
    suffix = "ص" if value.hour < 12 else "م"
    return f"{hour12}:{value:%M} {suffix}"


def format_datetime(value) -> str:
    """تاريخ وساعة: يوم/شهر/سنة ثم الساعة 12 مع ص/م."""
    if value is None:
        return ""
    return f"{format_date(value)} {format_time(value)}"


def format_amount(value, decimals: int = 2) -> str:
    """رقم بفواصل الآلاف وعدد الكسور المطلوب (من غير عملة)."""
    try:
        return f"{float(value):,.{decimals}f}"
    except (TypeError, ValueError):
        return str(value)


def format_percent(value, decimals: int = 2) -> str:
    """نسبة مئوية بصيغة موحّدة."""
    return f"{format_amount(value, decimals)}%"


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


# مدة ظهور رسالة النجاح (ثواني): أقل من حد الـ 15 ثانية
TOAST_SUCCESS_SECONDS = 12
# الخطأ بيفضل أطول من النجاح، لكن بيختفي لوحده كذلك: كارت ثابت مش بيتحرك
# مع الصفحة، فلو فضل للأبد بيغطي المحتوى وانت بتتحرك لتحت
TOAST_ERROR_SECONDS = 20


def notify(level: str, text, *, seconds=None) -> None:
    """رسالة نتيجة بتظهر في كارت ثابت أعلى الشاشة (position:fixed)، فمبتزحزحش أي حاجة في التخطيط.
    النجاح بيختفي لوحده بعد TOAST_SUCCESS_SECONDS، والخطأ/التحذير بعد TOAST_ERROR_SECONDS
    (والاتنين ليهم زر X للإغلاق الفوري).
    أول سطر = العنوان، والباقي تفاصيل. الكارت بينعمل في المتصفح من _TOAST_JS.
    (st.toast مش مستخدم: Streamlit 1.65 بيتجاهل أي toast جديد طول ما toast قديم لسه ظاهر.)
    """
    icon = {"success": "✅", "error": "❌", "warning": "⚠️"}.get(level, "ℹ️")
    if seconds is None:
        seconds = (
            TOAST_SUCCESS_SECONDS
            if level in ("success", "info")
            else TOAST_ERROR_SECONDS
        )
    elif seconds == "infinite":
        seconds = 0
    lines = [ln.strip() for ln in str(text).strip().splitlines() if ln.strip()]
    if not lines:
        return
    if ord(lines[0][0]) < 0x2000:  # النص مش بادئ بإيموجي
        lines[0] = f"{icon} {lines[0]}"
    body = "".join(f"<p>{html.escape(ln)}</p>" for ln in lines)
    kind = level if level in ("success", "error", "warning") else "info"
    # المعرّف ثابت لكل (مستوى + نص): إعادة رسم الصفحة بتعمل نفس الرسالة تاني،
    # ولو المعرّف اتغيّر كل مرة الكارت بيتكرر على الشاشة (اتشاف 4 كروت مرة واحدة،
    # اتنين منهم لمدخلات قديمة). بنفس المعرّف، السكربت بيعرض الكارت مرة واحدة بس.
    notice_id = hashlib.md5(f"{kind}|{text}".encode()).hexdigest()[:16]
    st.html(
        f'<div class="bc-toast-src" data-id="{notice_id}" data-level="{kind}" '
        f'data-ms="{int(seconds) * 1000}">{body}</div>'
    )


def clear_notice(level: str) -> None:
    """اقفل كارت الرسائل الحالي لمستوى معيّن (بيتنادى لما الحالة اللي أنتجته تتحل)."""
    kind = level if level in ("success", "error", "warning") else "info"
    st.html(f'<div class="bc-toast-src" data-clear="{kind}"></div>')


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


# الوضع الغامق هو الأساس، والفاتح اختيار بيحترم.
#
# Streamlit بيقرا الثيم من localStorage ("System" / "Light" / "Dark") وقت تحميل
# الصفحة بس. قبل كده كنا بنكتب "Dark" على كل تحميل، فمستخدم اختار الفاتح كان
# بيرجع غامق في أول تحديث للصفحة، والفاتح ماكانش بيوصل أصلاً.
#
# دلوقتي: اختيار "Light" صريح بيتساب زي ما هو. أي حاجة تانية (مفيش قيمة، أو
# "System") معناها إن محدش اختار، فبنكتب "Dark" ونعمل reload مرة واحدة. الحارس
# (sessionStorage) بيمنع تكرار الـ reload لو التخزين محجوب أو الصفحة اتحملت تاني
# بسرعة.
_DARK_DEFAULT_JS = """
(function () {
  if (window.__bcDarkDefault) { return; }
  window.__bcDarkDefault = true;
  try {
    var key = 'stActiveTheme-' + window.location.pathname + '-v2';
    var stored = window.localStorage.getItem(key);
    if (stored === '"Light"') { return; }
    if (stored === '"Dark"') { return; }
    var last = Number(window.sessionStorage.getItem('bcDarkForcedAt') || 0);
    if (Date.now() - last > 15000) {
      window.localStorage.setItem(key, '"Dark"');
      window.sessionStorage.setItem('bcDarkForcedAt', String(Date.now()));
      window.location.reload();
    }
  } catch (e) { /* التخزين محجوب: نكمل بالثيم الافتراضي */ }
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


_TOAST_JS = """
(function () {
  if (window.__bcToastMgr) { return; }
  window.__bcToastMgr = true;
  function root() {
    var r = document.getElementById('bc-toast-root');
    if (!r) {
      r = document.createElement('div');
      r.id = 'bc-toast-root';
      r.setAttribute('role', 'region');
      r.setAttribute('aria-label', 'Notifications');
      document.body.appendChild(r);
    }
    return r;
  }
  function cards() {
    return [].slice.call(root().querySelectorAll('.bc-toast'));
  }
  function closeCard(card) {
    if (!card.parentNode) { return; }
    card.classList.add('bc-out');
    setTimeout(function () { if (card.parentNode) { card.parentNode.removeChild(card); } }, 220);
  }
  function closeLevel(lvl) {
    cards().forEach(function (c) {
      if (c.getAttribute('data-level') === lvl) { closeCard(c); }
    });
  }
  function show(src) {
    if (src.__bcShown) { return; }
    src.__bcShown = true;
    var lvl = src.getAttribute('data-level') || 'info';
    // كارت واحد لكل مستوى: الرسالة السابقة بتتقفل قبل ما الجديدة تظهر،
    // فمش بيتجمع على الشاشة أربع كروت لمدخلات قديمة.
    closeLevel(lvl);
    var ms = parseInt(src.getAttribute('data-ms') || '0', 10);
    var card = document.createElement('div');
    var cls = {success: 'bc-success', error: 'bc-error', warning: 'bc-warning'};
    card.className = 'bc-toast ' + (cls[lvl] || 'bc-info');
    card.setAttribute('data-level', lvl);
    card.setAttribute('role', lvl === 'error' ? 'alert' : 'status');
    var body = document.createElement('div');
    body.className = 'bc-toast-body';
    body.innerHTML = src.innerHTML;
    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'bc-toast-x';
    x.setAttribute('aria-label', 'إغلاق');
    x.textContent = '\\u00D7';
    x.addEventListener('click', function () { closeCard(card); });
    card.appendChild(body);
    card.appendChild(x);
    root().appendChild(card);
    if (ms > 0) { setTimeout(function () { closeCard(card); }, ms); }
  }
  function scan() {
    var list = document.querySelectorAll('.bc-toast-src');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      var lvl = el.getAttribute('data-clear');
      if (lvl) {
        if (!el.__bcDone) { el.__bcDone = true; closeLevel(lvl); }
        continue;
      }
      show(el);
    }
  }
  new MutationObserver(scan).observe(document.body, {childList: true, subtree: true});
  scan();
})();
"""


def load_light_theme_css(css_dir: str) -> None:
    """
    Inject css/light.css scoped to html[data-app-theme="light"].

    Dark stays the base look from styles.css. The attribute is set in the browser
    from the real Streamlit background color, so the light rules apply exactly when
    the page is light, whatever the device setting or st.context.theme says.
    """
    light_path = os.path.join(css_dir, "light.css")
    if os.path.exists(light_path):
        with open(light_path, encoding="utf-8") as f:
            css = scope_css_to_light_theme(f.read())
        st.markdown(f"<style>{css}</style>", unsafe_allow_html=True)
    else:
        # السكربت (الثيم الداكن الافتراضي + كارت الرسائل notify) لازم يتحمّل حتى لو light.css ناقص
        logger.warning(f"Light theme CSS not found at path: {light_path}")
    st.html(
        f"<script>{_THEME_SYNC_JS}\n{_DARK_DEFAULT_JS}\n{_TOAST_JS}</script>",
        unsafe_allow_javascript=True,
    )


def load_polish_css(css_dir: str) -> None:
    """Inject css/polish.css (rounded corners, hover/click motion, glow, emoji font)."""
    polish_path = os.path.join(css_dir, "polish.css")
    if not os.path.exists(polish_path):
        logger.warning(f"Polish CSS not found at path: {polish_path}")
        return
    with open(polish_path, encoding="utf-8") as f:
        st.markdown(f"<style>{f.read()}</style>", unsafe_allow_html=True)


# ارتفاع شريط Streamlit العلوي مش ثابت: بيختلف بين سطح المكتب والموبايل، وبيقصر
# ويطول مع شريط عنوان المتصفح. بنقيسه في المتصفح ونحطه في متغير CSS، والبادينج
# العلوي في polish.css بيتحسب منه، فكارت البطل يفضل تحت الشريط بمسافة واحدة
# مهما كان ارتفاعه. لو السكربت ما اشتغلش، polish.css بيرجع لـ 3.75rem.
_HEADER_OFFSET_JS = """
(function () {
  var root = document.documentElement;
  function apply() {
    var hdr = document.querySelector('[data-testid="stHeader"]');
    if (!hdr) { return; }
    var h = hdr.getBoundingClientRect().height;
    if (h > 0) { root.style.setProperty('--bc-hdr', Math.round(h) + 'px'); }
  }
  apply();
  if (window.__bcHdrWatch) { return; }
  window.__bcHdrWatch = true;
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', apply);
  var hdr = document.querySelector('[data-testid="stHeader"]');
  if (hdr && window.ResizeObserver) { new ResizeObserver(apply).observe(hdr); }
  // شريط عنوان الموبايل بيختفي ويظهر بعد التحميل، فبنعيد القياس مرتين
  setTimeout(apply, 300);
  setTimeout(apply, 1200);
})();
"""


def load_header_offset_script() -> None:
    """Set --bc-hdr from the real Streamlit header height so the top padding follows it."""
    st.html(f"<script>{_HEADER_OFFSET_JS}</script>", unsafe_allow_javascript=True)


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

  // دايرة فورية على زرار التحديث السريع والشامل بس: بتظهر لحظة الضغط (قبل ما السيرفر يرد)
  // عشان الضغطة تبان إنها اتسجلت من أول مرة، فمفيش داعي لدوسة تانية.
  (function () {
    var stl = document.createElement('style');
    stl.textContent =
      ".bc-pressed>div::before{content:'';display:inline-block;vertical-align:middle;" +
      "width:1rem;height:1rem;box-sizing:border-box;margin-inline-end:.5rem;" +
      "border:2.5px solid rgba(255,255,255,.28);border-top-color:#93c5fd;" +
      "border-radius:50%%;animation:bcPressSpin .8s linear infinite}" +
      "@keyframes bcPressSpin{to{transform:rotate(360deg)}}";
    document.head.appendChild(stl);
    document.addEventListener('pointerdown', function (e) {
      // الدايرة بتظهر على زرار التحديث السريع وزرار التحديث الشامل بس، ومفيش زرار تاني
      var b = e.target && e.target.closest
        ? e.target.closest('.st-key-update_button_real button, .st-key-admin_update_run button')
        : null;
      if (!b || b.disabled) { return; }
      b.classList.add('bc-pressed');
      setTimeout(function () { b.classList.remove('bc-pressed'); }, 8000);
    }, true);
  })();

  // تثبيت طول الصفحة وقت rerun بعد ضغطة زرار: Streamlit بيفضّي ويعيد رسم أجزاء من الصفحة
  // لحظياً فالطول بينقص، والمتصفح بيقص السكرول لو المستخدم قريب من آخر الصفحة (زي لوحة الأدمن)
  // وبعد ما الطول يرجع السكرول مبيرجعش، فالصفحة تبان إنها نطّت. التثبيت بيتشال لما الطول يثبت.
  (function () {
    var pinTimer = null, pinStart = 0, lastH = -1, since = 0;
    function box() {
      return document.querySelector('[data-testid="stMainBlockContainer"]');
    }
    function release() {
      clearInterval(pinTimer);
      pinTimer = null;
      var c = box();
      if (c) { c.style.minHeight = ''; }
    }
    document.addEventListener('pointerdown', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button') : null;
      var c = box();
      if (!b || b.disabled || !c) { return; }
      c.style.minHeight = c.offsetHeight + 'px';
      pinStart = Date.now();
      lastH = -1;
      since = pinStart;
      if (pinTimer) { return; }
      pinTimer = setInterval(function () {
        var now = Date.now();
        var cc = box();
        if (!cc) { release(); return; }
        var h = cc.scrollHeight;
        if (h !== lastH) { lastH = h; since = now; }
        if ((now - pinStart > 2000 && now - since > 1200) || now - pinStart > 20000) {
          release();
        }
      }, 150);
    }, true);
  })();

  scan(document.body);
  setInterval(function () { scan(document.body); }, 1000);
})();
""" % AUTO_DISMISS_SECONDS


def render_button_spinner(*keys: str) -> None:
    """دايرة تحميل صغيرة في نص الزرار (CSS بس) طول ما التحديث شغال.

    مفيش JavaScript ومفيش rerun ومفيش انتظار: بتتحط في الصفحة بس وقت ما التحديث
    شغال، وأول ما يخلص الصفحة بتتعمل من غير الـ CSS ده فالدايرة بتختفي لوحدها.
    الزرار بيفضل شغال والصفحة متتوقفش.
    """
    sel = ",".join(f".st-key-{k} button > div" for k in keys)
    if not sel:
        return
    css = (
        f"{sel}{{display:flex;align-items:center;justify-content:center;gap:.6rem;}}"
        + ",".join(f".st-key-{k} button > div::before" for k in keys)
        + "{content:'';flex:none;width:1rem;height:1rem;box-sizing:border-box;"
        "border:2.5px solid rgba(255,255,255,.28);border-top-color:#93c5fd;"
        "border-radius:50%;animation:bcBtnSpin .8s linear infinite;}"
        "@keyframes bcBtnSpin{to{transform:rotate(360deg);}}"
        + ",".join(f".st-key-{k} button p" for k in keys)
        + "{animation:bcLblPulse 1.4s ease-in-out infinite;}"
        "@keyframes bcLblPulse{0%,100%{opacity:1;}50%{opacity:.6;}}"
        "@media (prefers-reduced-motion:reduce){"
        + ",".join(f".st-key-{k} button > div::before" for k in keys)
        + "{animation-duration:2s;}}"
    )
    st.markdown(f"<style>{css}</style>", unsafe_allow_html=True)


LABEL_HOLD_SECONDS = 15
_LABEL_COLORS = {"new": "#4ade80", "fail": "#f87171"}
_LABEL_COLORS_LIGHT = {"new": "#15803d", "fail": "#b91c1c"}


def render_button_result(info) -> None:
    """
    لون اسم الزر بعد ما التحديث يخلص: أخضر (فيه بيانات جديدة) أو أحمر (فشل) لمدة LABEL_HOLD_SECONDS
    ثانية وبعدين يرجع لونه العادي لوحده. "مفيش جديد" = من غير تغيير (الأبيض العادي).
    بيتحسب من الوقت المنقضي، فلو الصفحة اتعملها rerun في النص الحركة بتكمل من مكانها.
    """
    if not info:
        return
    color = _LABEL_COLORS.get(info.get("result"))
    key = info.get("key")
    if not color or not key:
        return
    elapsed = time.time() - float(info.get("at", 0))
    if elapsed < 0 or elapsed >= LABEL_HOLD_SECONDS:
        return
    sel = f".stApp.stApp .st-key-{key} button[kind] p"
    # لون الاسم (var(--bcl)) متعرف في polish.css، وهنا بنحرك المتغير المسجل (@property) بس
    css = (
        f"{sel}{{"
        f"animation:bcLblHold {LABEL_HOLD_SECONDS}s linear forwards !important;"
        f"animation-delay:-{elapsed:.2f}s !important;}}"
        f"@keyframes bcLblHold{{0%,80%{{--bcl:{color};}}100%{{--bcl:#ffffff;}}}}"
        # الوضع الفاتح: ألوان أغمق وبترجع لأزرق غامق مش لأبيض (الأبيض مش باين على الخلفية الفاتحة)
        f'html[{LIGHT_THEME_ATTR}="light"] {sel}{{'
        f"animation-name:bcLblHoldLight !important;}}"
        f"@keyframes bcLblHoldLight{{0%,80%{{--bcl:{_LABEL_COLORS_LIGHT[info.get('result')]};}}"
        f"100%{{--bcl:#1e3a8a;}}}}"
    )
    st.markdown(f"<style>{css}</style>", unsafe_allow_html=True)


_BOOT_COVER_CSS = (
    ".bc-boot{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;"
    "align-items:center;justify-content:center;gap:1.1rem;background:#0e1117;color:#e2e8f0;"
    "animation:bcBootCap .35s ease 10s forwards}"
    "html[data-app-theme=light] .bc-boot{background:#ffffff;color:#0f172a}"
    ".bc-boot-spin{width:2.6rem;height:2.6rem;box-sizing:border-box;border-radius:50%;"
    "border:4px solid rgba(147,197,253,.25);border-top-color:#93c5fd;"
    "animation:bcBootSpin .9s linear infinite}"
    "html[data-app-theme=light] .bc-boot-spin{border-color:rgba(37,99,235,.2);border-top-color:#2563eb}"
    ".bc-boot-by{font-size:1rem;font-weight:600;letter-spacing:.02em;direction:rtl;text-align:center}"
    ".bc-boot-by b{color:#93c5fd}"
    "html[data-app-theme=light] .bc-boot-by b{color:#1d4ed8}"
    ".bc-boot.bc-lift,html.bc-booted .bc-boot{opacity:0;visibility:hidden;pointer-events:none;"
    "transition:opacity .35s ease,visibility 0s linear .35s}"
    "@keyframes bcBootSpin{to{transform:rotate(360deg)}}"
    "@keyframes bcBootCap{to{opacity:0;visibility:hidden;pointer-events:none}}"
    "@media (prefers-reduced-motion:reduce){.bc-boot-spin{animation-duration:2.4s}}"
)

# بيرفع شاشة التغطية لما زرار التحديث يتركب ويثبت طول الصفحة. حد أقصى 10 ثواني من JS،
# وبرضه 10 ثواني من CSS لوحده (animation bcBootCap) فلو الـ JS ما اشتغلش الشاشة بتتشال برضه.
_BOOT_LIFT_JS = """
(function () {
  if (window.__bcBoot) { return; }
  window.__bcBoot = true;
  var t0 = Date.now(), lastH = -1, since = Date.now(), iv = null;
  function lift() {
    clearInterval(iv);
    document.documentElement.classList.add('bc-booted');
    var c = document.querySelector('.bc-boot');
    if (c) { c.classList.add('bc-lift'); }
  }
  iv = setInterval(function () {
    var now = Date.now();
    if (now - t0 > 10000) { lift(); return; }
    var b = document.querySelector('.st-key-update_button_real button');
    var ready = !!b && b.getBoundingClientRect().width > 20;
    var m = document.querySelector('[data-testid="stMain"]') || document.body;
    var h = m.scrollHeight;
    if (h !== lastH) { lastH = h; since = now; }
    if (ready && now - since > 700 && now - t0 > 500) { lift(); }
  }, 100);
})();
"""


def render_boot_cover(author: str) -> None:
    """شاشة تغطية بلون التطبيق ودايرة تحميل مع اسم المصمم، بتظهر مرة واحدة أول ما الجلسة تفتح.

    بتتشال لوحدها لما الصفحة تجهز (load_auto_dismiss_script بيحط JS الرفع)، وبعد 10 ثواني
    بالكتير من غير JS خالص. بعد أول تشغيل مبتتعرضش تاني في نفس الجلسة.
    """
    # الخانة بتتحجز في كل تشغيل (فاضية بعد أول مرة): لو العنصر اختفى بعد أول مرة، كل عناصر الصفحة
    # بتتزحزح خانة وStreamlit بيرسم نسخة جديدة فوق القديمة لحد ما التشغيل يخلص، فالصفحة بتنط لتحت.
    slot = st.empty()
    if st.session_state.get("_boot_cover_done"):
        # بعد أول تشغيل الخانة تفضل محجوزة بعنصر ارتفاعه صفر: لو سيبتها st.empty()
        # الـ CSS بيخفيها (display:none) فالفجوة اللي قبل الكارت بتختفي وكل حاجة
        # فوق بتطلع 16px لفوق — الكارت كان بيروح تحت شريط Streamlit بعد أي rerun كامل.
        slot.markdown(
            '<div class="bc-boot-hold" aria-hidden="true"></div>',
            unsafe_allow_html=True,
        )
        return
    st.session_state["_boot_cover_done"] = True
    slot.markdown(
        f"<style>{_BOOT_COVER_CSS}</style>"
        '<div class="bc-boot" role="status" aria-label="جاري التحميل">'
        '<div class="bc-boot-spin"></div>'
        f'<div class="bc-boot-by">صُمم بواسطة <b>{html.escape(author)}</b></div></div>',
        unsafe_allow_html=True,
    )


def load_auto_dismiss_script() -> None:
    """رسائل النجاح/المعلومات تختفي لوحدها بعد AUTO_DISMISS_SECONDS.

    من غير rerun: مفيش تعتيم ومفيش قفزة في الصفحة، والرسائل اللي محتاجة
    تصرف (error) بتفضل زي ما هي.
    """
    try:
        st.html(
            f"<script>{_AUTO_DISMISS_JS}\n{_BOOT_LIFT_JS}</script>",
            unsafe_allow_javascript=True,
        )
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


# =============================================================================
# حقل القيمة الاسمية: قراءة النص وتنسيقه
# الحقل نصّي مش حقل أرقام، لأن حقل الأرقام بيعرض 250000 من غير فواصل آلاف،
# فصفر زايد أو ناقص مش بيبان في الحقل نفسه.
# =============================================================================
_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_AMOUNT_NOISE = str.maketrans(
    {",": None, "٬": None, "\u00a0": None, "_": None, " ": None}
)


def parse_face_value(raw) -> Optional[float]:
    """حوّل نص القيمة الاسمية لرقم، أو None لو مش رقم مفهوم.

    بيقبل "25,000" و"٢٥٬٠٠٠" و"25000" والمسافات، وكمان العلامة العشرية العربية.
    """
    if raw is None or isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        value = float(raw)
    else:
        text = str(raw).translate(_ARABIC_DIGITS).translate(_AMOUNT_NOISE)
        text = text.replace("٫", ".").strip()
        if not text:
            return None
        try:
            value = float(text)
        except ValueError:
            return None
    if value != value or value in (float("inf"), float("-inf")):
        return None
    return value


def format_face_value(value) -> str:
    """القيمة الاسمية بفواصل الآلاف: 25000 → "25,000"."""
    return f"{int(round(float(value))):,}"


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
        maximum = Decimal(str(C.MAX_T_BILL_AMOUNT))
    except (InvalidOperation, TypeError, ValueError):
        return "القيمة الاسمية غير صحيحة."
    if not amount.is_finite():
        return "القيمة الاسمية غير صحيحة."
    if amount < minimum:
        return f"أقل قيمة اسمية هي {int(minimum):,} جنيه."
    if amount > maximum:
        return f"أعلى قيمة اسمية هي {isolate_ltr(f'{int(maximum):,}')} جنيه."
    if amount % step != 0:
        # الأرقام معزولة LTR: من غير العزل الأقواس بتتقفل في الناحية الغلط في العربي
        examples = " أو ".join(isolate_ltr(f"{int(step) * k:,}") for k in (1, 2, 3))
        return (
            f"يجب أن تكون القيمة الاسمية من مضاعفات {isolate_ltr(f'{int(step):,}')} "
            f"جنيه (مثل {examples})."
        )
    return None


TABLE_TEXT_COLOR = "#0f172a"
TABLE_EMPTY_TEXT = "—"


def _table_cell_text(value):
    """نفس شكل الأرقام اللي Streamlit بيعرضه (لحد 4 كسور، من غير أصفار زيادة)."""
    if isinstance(value, float):
        if value != value:  # NaN
            return TABLE_EMPTY_TEXT
        return f"{value:,.2f}"
    if value is None:
        return TABLE_EMPTY_TEXT
    if isinstance(value, int) and not isinstance(value, bool):
        return f"{value:,}"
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
