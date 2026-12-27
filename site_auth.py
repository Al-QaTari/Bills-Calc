"""
مصادقة الموقع نفسها: كلمة مرور بهاش، وجلسة قابلة للإبطال، وقفل بيعدّي إعادة
التشغيل، وهوية مخزّنة مش في ذاكرة العملية.

البند D-4 (وB-41) في ملف المشاكل النهائي 2026-12-17. الأربعة اللي كانوا مكسورين:

1. الكلمة كانت بتتقارن نصًا (`hmac.compare_digest` على النص المضبوط). دلوقتي
   المقارنة دايمًا على هاش argon2id. لو الإعداد لسه نص قديم، بيتعمله هاش مرة
   واحدة في الذاكرة ومقارنة النص بتختفي، والتحذير بيطلب التحويل للهاش.
2. الجلسة كانت `session_state` بمهلة بس: مفيش طريقة تلغيها. دلوقتي الجلسة صف في
   القاعدة بمُعرّف، والتحقق منها بيقرا الصف، فالإلغاء بيسري على طول.
3. القفل كان عدّاد في ذاكرة العملية، فإعادة تشغيل أو بروسيس تاني بيصفّره. دلوقتي
   المحاولات صفوف في القاعدة، والقفل بيتقرا منها.
4. الهوية (مين داخل) كانت في `session_state`. دلوقتي الهوية في صف الجلسة،
   و`st.session_state` بيحمل المُعرّف بس.

في وضع القراءة فقط (BILLS_READ_ONLY) مفيش كتابة خالص: الجلسة والمحاولات بيتحفظوا
في الذاكرة، والوضع ده بيعلن نفسه في الواجهة بدل ما يبان كأنه قفل دائم.
"""

from __future__ import annotations

import logging
import secrets
import time
from dataclasses import dataclass
from typing import Any, Dict, List, Optional

import db_access

logger = logging.getLogger(__name__)

PASSWORD_HASH_ENV = "LEDGER_PASSWORD_HASH"
PASSWORD_ENV = "LEDGER_PASSWORD"
SESSION_TTL_SECONDS = 900

# أقل مدة بين كتابتين لصف الجلسة الواحدة (البند 49). كل rerun في Streamlit كان
# بيكتب الصف من جديد؛ التمديد محتاج يبان في القاعدة كل دقيقة كفاية.
TOUCH_WRITE_INTERVAL = 60
MAX_ATTEMPTS = 5
GLOBAL_MAX_FAILS = 20
GLOBAL_WINDOW_SECONDS = 600
LOCK_SECONDS = 300
PRINCIPAL = "owner"

SESSION_TABLE = "site_sessions"
ATTEMPT_TABLE = "site_login_attempts"


@dataclass(frozen=True)
class LoginResult:
    """نتيجة محاولة دخول: نجحت؟ ومُعرّف الجلسة لو نجحت، والرسالة للمستخدم."""

    ok: bool
    session_id: Optional[str] = None
    message: str = ""


# ---------------------------------------------------------------------------
# كلمة المرور: هاش دايمًا، ومفيش مقارنة نص
# ---------------------------------------------------------------------------
def hash_password(password: str) -> str:
    """هاش argon2id لكلمة مرور (نفس اللي scripts/hash_password.py بيطبعه)."""
    from argon2 import PasswordHasher

    return PasswordHasher().hash(password)


# الهاش المشتق من نص قديم، مرة واحدة في عمر العملية (البند 48).
# قبل كده كان argon2id بيتحسب من جديد في كل نداء - وده مش غلط أمنيًا بس، هو كمان
# بيستهلك ~100ms وذاكرة مع كل تحقق، وأي نداءين بيرجعوا هاشين مختلفين لنفس النص.
_DERIVED_HASH: Optional[tuple] = None


def _configured_hash() -> str:
    """الهاش المضبوط، أو هاش مشتق مرة واحدة من النص القديم (مع تحذير)."""
    global _DERIVED_HASH
    stored = db_access._setting(PASSWORD_HASH_ENV)
    if stored:
        return stored
    plain = db_access._setting(PASSWORD_ENV)
    if not plain:
        return ""
    # الكاش مربوط بالنص نفسه: تغيير كلمة المرور في الإعدادات بيلغي الكاش،
    # والنص الواحد مابيتحسبش أكتر من مرة في عمر العملية.
    if _DERIVED_HASH is None or _DERIVED_HASH[0] != plain:
        logger.warning(
            "LEDGER_PASSWORD نص في الإعدادات: اتحول لهاش مرة واحدة في الذاكرة للمقارنة، "
            "والأفضل تحويله لهاش ثابت في LEDGER_PASSWORD_HASH (scripts/hash_password.py)."
        )
        _DERIVED_HASH = (plain, hash_password(plain))
    return _DERIVED_HASH[1]


def is_configured() -> bool:
    return bool(_configured_hash())


def verify_password(candidate: str) -> bool:
    """مقارنة على الهاش. أي نص مش مطابق بيرجع False من غير ما نكشف السبب."""
    stored = _configured_hash()
    if not stored or not candidate:
        return False
    from argon2 import PasswordHasher
    from argon2.exceptions import InvalidHashError, VerifyMismatchError

    try:
        return bool(PasswordHasher().verify(stored, candidate))
    except (VerifyMismatchError, InvalidHashError):
        return False


# ---------------------------------------------------------------------------
# المخزن: صفوف في القاعدة، وذاكرة لوضع القراءة فقط
# ---------------------------------------------------------------------------
class AuthUnavailable(RuntimeError):
    """تعذر حفظ الجلسة في القاعدة: خطأ إعداد أو صلاحيات، مش وضع قراءة فقط.

    البند 46: الرسالة اللي بتوصل للزائر مصححة (مفيش اسم نوع الاستثناء ولا أسماء
    جداول على شاشة دخول عامة)، والتفصيل التقني بيتسجل في اللوج على `detail`.
    """

    def __init__(self, message: str, detail: str = ""):
        super().__init__(message)
        self.detail = detail


class AuthStore:
    """جلسات ومحاولات وقفل. القاعدة الأول، والذاكرة بديل صريح في وضع الطوارئ."""

    def __init__(self, engine=None, memory_only: bool = False):
        self.engine = engine
        self.memory_only = memory_only or engine is None
        self._sessions: Dict[str, Dict[str, Any]] = {}
        # آخر مرة اتكتب فيها صف كل جلسة (البند 49).
        self._touched: Dict[str, float] = {}
        self._attempts: List[float] = []
        self._warned = False

    # --- أدوات داخلية -----------------------------------------------------
    def _fall_back(self, error: Exception) -> None:
        """الذاكرة بديل في وضع القراءة فقط بس.

        أي فشل كتابة تاني (صلاحية ناقصة، جدول مش موجود، قاعدة واقعة) بيوقف الدخول
        برسالة واضحة. البديل الصامت كان بيخلي الجلسة تنحفظ في ذاكرة العملية، والدخول
        "ينجح" ومايتحفظش، وده بالظبط اللي بيحصل لو المنح ناقص في تركيب بارد.
        """
        if not db_access.read_only_mode():
            # التفصيل التقني (نوع الاستثناء، اسم الجدول، رسالة السواقة) في اللوج
            # وبس. اللي بيوصل للزائر رسالة مفهومة من غير أي أسماء داخلية (البند 46).
            raise AuthUnavailable(
                "تعذر فتح جلسة دلوقتي: خدمة الحفظ في القاعدة مش متاحة. "
                "جرّب تاني بعد شوية، ولو المشكلة استمرت كلّم مسؤول النظام.",
                detail=f"{type(error).__name__}: {error}",
            ) from error
        if not self._warned:
            logger.warning(
                "مصادقة الموقع بتشتغل في الذاكرة (%s): الجلسات والقفل مش صامدين "
                "لإعادة التشغيل ولا لبروسيس تاني.",
                type(error).__name__,
            )
            self._warned = True
        self.memory_only = True

    def _rows(self, sql: str, params: Optional[dict] = None) -> List[Any]:
        from sqlalchemy import text

        with self.engine.connect() as conn:
            return conn.execute(text(sql), params or {}).fetchall()

    def _write(self, sql: str, params: Optional[dict] = None) -> None:
        from sqlalchemy import text

        with self.engine.begin() as conn:
            conn.execute(text(sql), params or {})

    # --- الجلسات ----------------------------------------------------------
    def create_session(self, principal: str, ttl: int = SESSION_TTL_SECONDS) -> str:
        session_id = secrets.token_urlsafe(32)
        now = time.time()
        if not self.memory_only:
            try:
                self._write(
                    f"insert into {SESSION_TABLE} "
                    "(session_id, principal, created_at, expires_at, revoked_at) "
                    "values (:s, :p, :c, :e, null)",
                    {"s": session_id, "p": principal, "c": now, "e": now + ttl},
                )
                return session_id
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        self._sessions[session_id] = {
            "principal": principal,
            "expires_at": now + ttl,
            "revoked": False,
        }
        return session_id

    def principal(self, session_id: Optional[str]) -> Optional[str]:
        """مين صاحب الجلسة دي، أو None لو مش موجودة/منتهية/ملغية."""
        if not session_id:
            return None
        now = time.time()
        if not self.memory_only:
            try:
                rows = self._rows(
                    f"select principal, expires_at, revoked_at from {SESSION_TABLE} "
                    "where session_id = :s",
                    {"s": session_id},
                )
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
                rows = None
            if rows is not None:
                if not rows:
                    return None
                principal, expires_at, revoked_at = rows[0]
                if revoked_at is not None or float(expires_at) <= now:
                    return None
                return str(principal)
        row = self._sessions.get(session_id)
        if row is None or row["revoked"] or row["expires_at"] <= now:
            return None
        return str(row["principal"])

    def touch(self, session_id: str, ttl: int = SESSION_TTL_SECONDS) -> None:
        """تمديد المهلة مع النشاط (زي السلوك القديم، بس على الصف).

        الكتابة بتتأجل: كل rerun في Streamlit كان بيكتب صف الجلسة من جديد، والصف
        بيتحدث كل ثانية تقريبًا مع أي تفاعل (البند 49). التمديد بيحصل مرة كل
        TOUCH_WRITE_INTERVAL ثانية للجلسة الواحدة، وأي حاجة أقل من كده بتعدي من
        غير كتابة - والمهلة نفسها بتتحسب من آخر كتابة.
        """
        if not session_id:
            return
        now = time.time()
        if not self.memory_only:
            last = self._touched.get(session_id, 0.0)
            if now - last < TOUCH_WRITE_INTERVAL:
                return
            try:
                self._write(
                    f"update {SESSION_TABLE} set expires_at = :e where session_id = :s",
                    {"e": now + ttl, "s": session_id},
                )
                self._touched[session_id] = now
                return
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        row = self._sessions.get(session_id)
        if row is not None:
            row["expires_at"] = now + ttl

    def revoke(self, session_id: Optional[str]) -> None:
        if not session_id:
            return
        if not self.memory_only:
            try:
                self._write(
                    f"update {SESSION_TABLE} set revoked_at = :n where session_id = :s",
                    {"n": time.time(), "s": session_id},
                )
                return
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        row = self._sessions.get(session_id)
        if row is not None:
            row["revoked"] = True

    def revoke_all(self) -> None:
        """إلغاء كل الجلسات: صف لكل جلسة، والذاكرة كلها."""
        if not self.memory_only:
            try:
                self._write(
                    f"update {SESSION_TABLE} set revoked_at = :n where revoked_at is null",
                    {"n": time.time()},
                )
                return
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        for row in self._sessions.values():
            row["revoked"] = True

    # --- المحاولات والقفل --------------------------------------------------
    def record_failure(self, now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        if not self.memory_only:
            try:
                self._write(
                    f"insert into {ATTEMPT_TABLE} (attempt_id, attempted_at, outcome) "
                    "values (:i, :t, 'fail')",
                    {"i": secrets.token_urlsafe(12), "t": now},
                )
                return
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        self._attempts.append(now)

    def clear_failures(self) -> None:
        """نجاح الدخول بيصفّر العدّاد، ومابيمسحش سجل المحاولات (البند 47).

        قبل كده كان `delete from site_login_attempts`: أي دخول ناجح كان بيمسح سجل
        كل المحاولات الفاشلة، فأثر محاولات حد تاني (أو محاولات إزالة القفل) يختفي
        بمجرد ما صاحب الحساب يدخل. دلوقتي بنكتب صف 'ok'، والعدّاد بيعدّ الفشل اللي
        بعده بس - فالسجل بيفضل كامل والقفل بيفضل شغال.
        """
        if not self.memory_only:
            try:
                self._write(
                    f"insert into {ATTEMPT_TABLE} (attempt_id, attempted_at, outcome) "
                    "values (:i, :t, 'ok')",
                    {"i": secrets.token_urlsafe(12), "t": time.time()},
                )
                return
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        self._attempts.clear()

    def failures_since(self, since: float) -> int:
        if not self.memory_only:
            try:
                rows = self._rows(
                    f"select count(*) from {ATTEMPT_TABLE} "
                    "where outcome = 'fail' and attempted_at >= :s "
                    f"and attempted_at > coalesce((select max(attempted_at) from "
                    f"{ATTEMPT_TABLE} where outcome <> 'fail'), 0)",
                    {"s": since},
                )
                return int(rows[0][0]) if rows else 0
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
        return len([t for t in self._attempts if t >= since])

    def locked(self, now: Optional[float] = None) -> bool:
        """القفل بيعتمد على المحاولات المخزنة: بيعدّي إعادة التشغيل وبروسيس تاني.

        حدّان: محاولات قليلة في نافذة قصيرة (زي قفل الجلسة القديم، لكن مخزّن)،
        وسقف أعلى في نافذة أطول (محاولات من كل الجلسات).
        """
        now = time.time() if now is None else now
        recent = self.failures_since(now - LOCK_SECONDS)
        if recent >= MAX_ATTEMPTS:
            pass
        elif self.failures_since(now - GLOBAL_WINDOW_SECONDS) < GLOBAL_MAX_FAILS:
            return False
        if not self.memory_only:
            try:
                rows = self._rows(
                    f"select attempted_at from {ATTEMPT_TABLE} "
                    "where outcome = 'fail' order by attempted_at desc limit 1"
                )
                last = float(rows[0][0]) if rows else now
            except Exception as e:  # noqa: BLE001
                self._fall_back(e)
                last = self._attempts[-1] if self._attempts else now
        else:
            last = self._attempts[-1] if self._attempts else now
        return now < last + LOCK_SECONDS


# ---------------------------------------------------------------------------
# الواجهة اللي التطبيق بيستخدمها
# ---------------------------------------------------------------------------
_STORE: Optional[AuthStore] = None


def store(engine=None) -> AuthStore:
    """مخزن واحد لكل بروسيس (Streamlit بيعيد التنفيذ كتير)."""
    global _STORE
    if _STORE is None or (engine is not None and _STORE.engine is not engine):
        _STORE = AuthStore(engine=engine, memory_only=db_access.read_only_mode())
    return _STORE


def reset_store() -> None:
    """للاختبارات: مخزن جديد."""
    global _STORE
    _STORE = None


def login(candidate: str, engine=None, now: Optional[float] = None) -> LoginResult:
    now = time.time() if now is None else now
    if not is_configured():
        return LoginResult(False, None, "دفتر المحفظة مغلق: لم تُضبط كلمة المرور.")
    try:
        # البند 46: بناء المخزن نفسه كان بره الـtry. أي فشل فيه (رابط قاعدة غلط،
        # صلاحية مرفوضة) كان بيطلع لستريملت، وستريملت بيعرض نص الاستثناء للزائر.
        # مسار الفشل ده هو نفس الباب المقفول، فبيتقال بنفس الصياغة المصححة.
        auth = store(engine)
        if auth.locked(now):
            return LoginResult(
                False, None, "محاولات كثيرة خاطئة. انتظر قليلًا ثم أعد المحاولة."
            )
        if not (candidate or "").strip():
            return LoginResult(False, None, "أدخل كلمة المرور أولًا.")
        if not verify_password(candidate):
            auth.record_failure(now)
            return LoginResult(False, None, "كلمة المرور غير صحيحة.")
        auth.clear_failures()
        return LoginResult(True, auth.create_session(PRINCIPAL), "")
    except AuthUnavailable as error:
        logger.error("site auth unavailable: %s", error.detail or error)
        return LoginResult(False, None, str(error))
    except Exception as error:  # noqa: BLE001
        # أي فشل تاني في المسار ده (اتصال، صلاحية، جدول ناقص) بيوصل لنفس الشاشة
        # العامة، فبيتقال بنفس الصياغة. التفصيل في اللوج بس.
        logger.error("site auth store unavailable: %s", type(error).__name__)
        return LoginResult(
            False, None, "دفتر المحفظة مغلق: تعذّر الاتصال بقاعدة البيانات."
        )


def principal(session_id: Optional[str], engine=None) -> Optional[str]:
    return store(engine).principal(session_id)


def logout(session_id: Optional[str], engine=None) -> None:
    store(engine).revoke(session_id)


def logout_everywhere(engine=None) -> None:
    store(engine).revoke_all()
