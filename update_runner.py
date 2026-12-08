"""
تشغيل سكريبت التحديث في الخلفية (مرة واحدة في نفس الوقت للتطبيق كله).

ليه الملف ده؟ الزر كان بيشغّل update_data.py جوه سكريبت Streamlit نفسه ويستنى لحد ما يخلص،
فالصفحة كلها كانت واقفة، وأي ضغطة تانية في الوقت ده كانت بتقطع التشغيل أو بتطلع خطأ.
هنا التشغيل بيتم في thread مستقل، والواجهة بتسأل عن الحالة بس (get_state)، فمفيش زر
بيوقف حاجة تانية.

- single-flight: لو فيه تحديث شغال، start() بترجع False ومبتشغّلش واحد تاني
  (عشان مفيش حمل زيادة على قاعدة البيانات أو على موقع البنك المركزي).
- مهلة 300 ثانية: بعدها العملية بتتقتل.
- الحالة محفوظة في الذاكرة (process-wide)، فكل الجلسات بتشوف نفس الحالة.

فيه نوعين تشغيل، والاتنين بيتشاركوا نفس الحالة والـ single-flight:
- start(): التحديث الشامل — سكريبت update_data.py (بيجيب من موقع البنك المركزي).
- start_db_refresh(): التحديث السريع — قراءة أحدث بيانات محفوظة من القاعدة بس،
  في thread من غير سكريبت ولا متصفح ولا تنبيهات (بيخلص في أجزاء من الثانية).
"""

from __future__ import annotations

import logging
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Callable, Optional

logger = logging.getLogger(__name__)

UPDATE_TIMEOUT_SECONDS = 300
# مهلة قراءة القاعدة في التحديث السريع: لو القاعدة علّقت، الزرار ما يفضلش بيلف للأبد.
DB_REFRESH_TIMEOUT_SECONDS = 30
_TAIL_CHARS = 4000
_BASE_DIR = Path(__file__).resolve().parent

_lock = threading.Lock()
_state: dict = {
    "status": "idle",  # idle | running | success | failed | timeout
    "force_refresh": False,
    "kind": "quick",
    "started_at": 0.0,
    "finished_at": 0.0,
    "returncode": None,
    "stdout": "",
    "stderr": "",
    "run_id": 0,
    # نتيجة التشغيل للواجهة:
    #   new_data | no_new_data | layout_changed | failed  (التحديث الشامل، من سطر BC_RESULT)
    #   db_newer | db_same | db_empty   (التحديث السريع، من قراءة القاعدة)
    "result": None,
    # تفاصيل التحديث السريع (أحدث جلسة، وقت آخر حفظ، هل فيه أحدث) — الشامل مبيستخدمهاش
    "detail": {},
}


def parse_result(stdout: Optional[str]) -> Optional[str]:
    """آخر سطر "BC_RESULT: x" من خرج update_data.py (أو None لو مش موجود/قيمة غريبة)."""
    found = None
    for line in (stdout or "").splitlines():
        line = line.strip()
        if line.startswith("BC_RESULT:"):
            found = line.split(":", 1)[1].strip()
    # layout_changed: الصفحة اتغير شكلها (التشغيلة نجحت والتنبيه اتبعت) — لازم توصل للواجهة
    return (
        found
        if found in ("new_data", "no_new_data", "layout_changed", "failed")
        else None
    )


def _tail(text: Optional[str]) -> str:
    text = text or ""
    return text[-_TAIL_CHARS:]


def get_state() -> dict:
    """نسخة من الحالة الحالية (آمنة للقراءة من أي thread)."""
    with _lock:
        return dict(_state)


def is_running() -> bool:
    with _lock:
        return _state["status"] == "running"


def _finish(**fields) -> None:
    with _lock:
        _state.update(fields)
        _state["finished_at"] = time.time()


def _worker(
    cmd: list,
    timeout: float,
    popen: Callable = subprocess.Popen,
) -> None:
    proc = None
    try:
        proc = popen(
            cmd,
            cwd=str(_BASE_DIR),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                out, err = proc.communicate(timeout=10)
            except Exception:  # noqa: BLE001
                out, err = "", ""
            _finish(
                status="timeout",
                returncode=None,
                stdout=_tail(out),
                stderr=_tail(err),
                result="failed",
            )
            return
        _finish(
            status="success" if proc.returncode == 0 else "failed",
            returncode=proc.returncode,
            stdout=_tail(out),
            stderr=_tail(err),
            result=parse_result(out) if proc.returncode == 0 else "failed",
        )
    except (
        Exception
    ) as exc:  # noqa: BLE001  (أي خطأ لازم يقفل الحالة مش يسيبها running)
        if proc is not None:
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
        _finish(
            status="failed",
            returncode=None,
            stdout="",
            stderr=str(exc),
            result="failed",
        )


def start(
    force_refresh: bool = True,
    *,
    kind: str = "quick",
    timeout: float = UPDATE_TIMEOUT_SECONDS,
    popen: Callable = subprocess.Popen,
    script: Optional[str] = None,
) -> bool:
    """يبدأ التحديث في الخلفية. True لو بدأ، False لو فيه تحديث شغال بالفعل."""
    with _lock:
        if _state["status"] == "running":
            return False
        _state.update(
            status="running",
            force_refresh=bool(force_refresh),
            kind=kind,
            started_at=time.time(),
            finished_at=0.0,
            returncode=None,
            stdout="",
            stderr="",
            result=None,
            detail={},
            run_id=_state["run_id"] + 1,
        )
    cmd = [sys.executable, script or str(_BASE_DIR / "update_data.py")]
    if force_refresh:
        cmd.append("--force-refresh")
    thread = threading.Thread(
        target=_worker, args=(cmd, timeout, popen), name="update-runner", daemon=True
    )
    thread.start()
    return True


def _read_worker(read_fn: Callable[[], dict], timeout: float) -> None:
    """قراءة القاعدة في التحديث السريع (في thread، من غير سكريبت).

    القراءة نفسها بتتنفذ في thread جوهاني عشان نقدر نحط مهلة: join(timeout) وبعدها
    لو لسه شغالة بنسيبها (daemon) ونقول إنها خدت وقت أطول من المتوقع.
    """
    box: dict = {}

    def _call() -> None:
        try:
            box["value"] = read_fn()
        except BaseException as exc:  # noqa: BLE001  (أي خطأ لازم يقفل الحالة)
            box["error"] = exc

    worker = threading.Thread(target=_call, name="db-refresh-read", daemon=True)
    worker.start()
    worker.join(timeout)
    if worker.is_alive():
        logger.error("quick refresh timed out after %ss", timeout)
        _finish(
            status="timeout",
            result="failed",
            stderr=f"db read timeout after {timeout:g}s",
        )
        return
    if "error" in box:
        exc = box["error"]
        logger.error("quick refresh failed: %s: %s", type(exc).__name__, exc)
        _finish(status="failed", result="failed", stderr=f"{type(exc).__name__}: {exc}")
        return
    detail = box.get("value")
    if not isinstance(detail, dict):
        detail = {}
    if not detail.get("latest_session"):
        result = "db_empty"
    elif detail.get("newer"):
        result = "db_newer"
    else:
        result = "db_same"
    logger.info(
        "quick refresh ok: latest session %s (newer=%s) in %.2fs",
        detail.get("latest_session"),
        bool(detail.get("newer")),
        time.time() - _state.get("started_at", time.time()),
    )
    _finish(status="success", result=result, detail=detail)


def start_db_refresh(
    read_fn: Callable[[], dict],
    *,
    timeout: float = DB_REFRESH_TIMEOUT_SECONDS,
) -> bool:
    """التحديث السريع: قراءة أحدث بيانات محفوظة من القاعدة بس (مفيش سكريبت).

    True لو بدأ، False لو فيه تحديث شغال بالفعل (سريع أو شامل — الاتنين بيتشاركوا الحالة).
    """
    with _lock:
        if _state["status"] == "running":
            return False
        _state.update(
            status="running",
            force_refresh=False,
            kind="quick",
            started_at=time.time(),
            finished_at=0.0,
            returncode=None,
            stdout="",
            stderr="",
            result=None,
            detail={},
            run_id=_state["run_id"] + 1,
        )
    thread = threading.Thread(
        target=_read_worker,
        args=(read_fn, timeout),
        name="db-refresh",
        daemon=True,
    )
    thread.start()
    return True


def _reset_for_tests() -> None:
    with _lock:
        _state.update(
            status="idle",
            force_refresh=False,
            kind="quick",
            started_at=0.0,
            finished_at=0.0,
            returncode=None,
            stdout="",
            stderr="",
            run_id=0,
            result=None,
            detail={},
        )
