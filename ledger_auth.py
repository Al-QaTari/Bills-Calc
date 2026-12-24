"""
بوابة كلمة المرور لدفتر المحفظة.

- الباسورد بيتقرا من Streamlit Secrets (`LEDGER_PASSWORD_HASH` أولًا، وبعده
  `LEDGER_PASSWORD`) أو متغير بيئة بنفس الاسم.
- المقارنة دايمًا على هاش argon2id (site_auth). مفيش مقارنة نص خالص.
- لو الباسورد مش مضبوط: الدفتر يتقفل بالكامل (مفيش قراءة ولا كتابة).
- الجلسة صف في القاعدة بمُعرّف، فالخروج أو الإلغاء بيسري على طول، والقفل
  بيتقرا من القاعدة فيعدّي إعادة التشغيل وبروسيس تاني.
- مفيش باسورد افتراضي لأن المستودع عام.
"""

import logging

import streamlit as st

import constants as C
import site_auth
from utils import notify

logger = logging.getLogger(__name__)

_SESSION_KEY = "ledger_session_id"


def _engine():
    """نفس محرك الدفتر لو متاح (صفوف الجلسة في نفس القاعدة)، وإلا الذاكرة."""
    try:
        import ledger

        return ledger._get_engine()
    except Exception as e:  # noqa: BLE001
        logger.warning("ledger auth: no database engine (%s)", type(e).__name__)
        return None


def _store():
    return site_auth.store(_engine())


def is_configured() -> bool:
    return site_auth.is_configured()


def is_authenticated() -> bool:
    """مين داخل: بيتقرا من صف الجلسة، مش من ذاكرة العملية."""
    if not is_configured():
        return False
    return (
        site_auth.principal(st.session_state.get(_SESSION_KEY), _engine()) is not None
    )


def check_password(candidate: str) -> bool:
    return site_auth.verify_password(candidate)


def rerun_here() -> None:
    """إعادة تشغيل الجزء الحالي بس لو احنا جوه fragment، وإلا الصفحة كلها (من غير ما الشاشة تتسحب)."""
    try:
        st.rerun(scope="fragment")
    except st.errors.StreamlitAPIException:
        st.rerun()


def logout() -> None:
    site_auth.logout(st.session_state.pop(_SESSION_KEY, None), _engine())


def logout_everywhere() -> None:
    """إلغاء كل الجلسات (كل الأجهزة): الصفوف كلها بتتقفل."""
    site_auth.logout_everywhere(_engine())
    st.session_state.pop(_SESSION_KEY, None)


def rerun_page() -> None:
    """إعادة تشغيل الصفحة كلها: شريط "محفظتي" في أولها بيتغير بين مخفي/ظاهر مع الدخول والخروج."""
    st.rerun()


def require_auth(key: str) -> bool:
    """
    بيرجع True لو المستخدم داخل. غير كده بيرسم نموذج الدخول ويرجع False.
    بيجدد مهلة الجلسة مع كل نشاط.
    """
    if not is_configured():
        st.error("دفتر المحفظة مغلق: لم تُضبط كلمة المرور.")
        return False

    session_id = st.session_state.get(_SESSION_KEY)
    if session_id and is_authenticated():
        _store().touch(session_id, C.LEDGER_SESSION_TIMEOUT_SECONDS)
        return True

    # القفل قبل النموذج: وقت القفل مفيش خانة تتكتب أصلًا (زي السلوك القديم).
    if _store().locked():
        notify("error", "محاولات كثيرة خاطئة. انتظر قليلًا ثم أعد المحاولة.")
        return False

    # V15: الحالة المقفولة كانت بتشبه الدفتر الفاضي. البانر ده بيقول إن فيه دفتر
    # مستخبي وراه كلمة مرور، والحقل والزرار بقوا في سطر واحد (وعلى الموبايل تحت
    # بعض بعرض القسم)، بدل حقل بعرض الصفحة وزرار صغير تحته.
    with st.container(key="ledger_lock"):
        st.markdown(
            "<div class='ledger-lock-head'>"
            "<span class='ledger-lock-icon' aria-hidden='true'>🔒</span>"
            "<div><div class='ledger-lock-title'>الدفتر مقفول</div>"
            "<div class='ledger-lock-sub'>أذونك وأرقامك مخفية لحد ما تدخل كلمة المرور."
            "</div></div></div>",
            unsafe_allow_html=True,
        )
        with st.form(f"ledger_login_{key}"):
            field_col, button_col = st.columns(
                [3, 1], vertical_alignment="bottom", gap="small"
            )
            with field_col:
                pwd = st.text_input(
                    "كلمة مرور الدفتر",
                    type="password",
                    label_visibility="collapsed",
                    placeholder="كلمة مرور الدفتر",
                    key=f"ledger_pwd_{key}",
                )
            with button_col:
                submitted = st.form_submit_button("دخول", width="stretch")
    if submitted:
        result = site_auth.login(pwd, _engine())
        if result.ok:
            st.session_state[_SESSION_KEY] = result.session_id
            rerun_page()
        else:
            notify("error", result.message)
    return False
