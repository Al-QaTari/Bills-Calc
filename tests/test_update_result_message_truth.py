"""كارت نتيجة التحديث: واحد بس لكل تشغيل، وكلامه يوصف اللي حصل فعلًا.

- قبل كده كان بيطلع كارتين لما التحديث يبدأ من لوحة الأدمن (واحد من الصفحة الرئيسية
  وواحد من اللوحة). دلوقتي المصدر الوحيد هو render_update_status في الصفحة الرئيسية.
- وقبل كده كمان كان بيكتب "تم جلب أحدث البيانات" بمجرد إن التشغيل نجح، حتى لو السكريبت
  رجع BC_RESULT: no_new_data (مفيش عطاء جديد). دلوقتي النص بيتبع state["result"].
"""

import pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _read(*parts: str) -> str:
    return (ROOT.joinpath(*parts)).read_text(encoding="utf-8")


def _admin_update_block() -> str:
    src = _read("secret_admin_panel.py")
    return src.split("🚀 التحديث الشامل", 1)[1].split("def _render_database_tab", 1)[0]


# ---------------- نص الرسالة بيتبع نتيجة التشغيل الفعلية ----------------
def test_new_data_says_a_new_auction_was_fetched():
    from ui import home_page

    # "اتجلب من الموقع" بقيت للشامل بس: السريع مبقاش بيروح للموقع خالص
    level, text = home_page._update_result_message(
        {"status": "success", "kind": "full", "result": "new_data"}
    )
    assert level == "success"
    assert "عطاء جديد" in text and "تم جلب" in text
    assert "لا يوجد عطاء جديد" not in text


def test_no_new_data_does_not_claim_new_data_was_fetched():
    from ui import home_page

    level, text = home_page._update_result_message(
        {"status": "success", "kind": "full", "result": "no_new_data"}
    )
    assert level == "success"
    # النص اللي كان بيكذب: "تم جلب أحدث البيانات"
    assert "تم جلب عطاء" not in text
    assert "لا يوجد عطاء جديد" in text
    assert "الأحدث" in text  # آخر عطاء في القاعدة هو الأحدث


def test_kind_is_named_in_the_message():
    from ui import home_page

    _, quick = home_page._update_result_message(
        {
            "status": "success",
            "kind": "quick",
            "result": "db_same",
            "detail": {"latest_session": "03/12/2026"},
        }
    )
    _, full = home_page._update_result_message(
        {"status": "success", "kind": "full", "result": "no_new_data"}
    )
    assert "السريع" in quick and "الشامل" in full


def test_success_without_result_marker_makes_no_claim():
    from ui import home_page

    level, text = home_page._update_result_message(
        {"status": "success", "kind": "full"}
    )
    assert level == "success"
    assert "تم جلب" not in text and "عطاء جديد" not in text


def test_failed_result_keeps_the_error_path():
    from ui import home_page

    level, text = home_page._update_result_message(
        {"status": "success", "kind": "full", "result": "failed"}
    )
    assert level == "error" and "لم يكتمل التحديث" in text


def test_timeout_and_crash_stay_errors():
    from ui import home_page

    level, text = home_page._update_result_message(
        {"status": "timeout", "kind": "full"}
    )
    assert level == "error" and "انتهت مهلة" in text
    # السريع بقى بيقرا من القاعدة، فالفشل بيقول كده (مش "فشل التحديث من الموقع")
    level, text = home_page._update_result_message(
        {"status": "timeout", "kind": "quick"}
    )
    assert level == "error" and "لم تستجب" in text
    level, text = home_page._update_result_message(
        {"status": "failed", "kind": "quick", "stderr": "boom"}
    )
    assert level == "error" and "تعذّرت القراءة" in text and "boom" not in text


# ---------------- كارت واحد بس لكل تشغيل ----------------
def test_one_card_per_run_even_when_the_update_started_from_the_admin_panel(
    monkeypatch,
):
    import streamlit as st

    from ui import home_page

    toasts = []
    monkeypatch.setattr(
        home_page, "notify", lambda lvl, txt, **k: toasts.append((lvl, txt))
    )
    state = {
        "status": "success",
        "run_id": 11,
        "kind": "full",
        "result": "no_new_data",
        "stdout": "",
    }
    monkeypatch.setattr(home_page.update_runner, "get_state", lambda: dict(state))

    st.session_state.pop("update_seen_run", None)
    home_page.render_update_status()  # أول فتح: نتيجة قديمة مش خبر جديد
    assert toasts == []
    state["run_id"] = 12  # تحديث شامل جديد بدأ من لوحة الأدمن وخلص
    home_page.render_update_status()
    home_page.render_update_status()  # كارت واحد بس لكل تشغيل، مش واحد لكل رندر
    assert len(toasts) == 1
    assert "لا يوجد عطاء جديد" in toasts[0][1]


def test_admin_panel_no_longer_raises_its_own_result_card():
    block = _admin_update_block()
    assert "notify(" not in block
    assert "تم التحديث بنجاح!" not in block
    # السجل نفسه لسه موجود
    assert "سجل التحديث 📄" in block and "التفاصيل 🔍" in block


def test_home_page_status_renders_before_the_admin_panel():
    # الكارت الوحيد بيتولد في الصفحة الرئيسية، فلازم تتنده قبل اللوحة في نفس السكريبت
    src = _read("app.py")
    assert src.index("render_home_page()") < src.index("render_secret_admin_panel(")


def test_the_old_claim_is_gone_from_the_toast_texts():
    # الادعاء القديم ("تم جلب أحدث البيانات") مكانش يفضل في أي نص بيظهر للمستخدم
    from ui import home_page

    for result in ("new_data", "no_new_data", None):
        _, text = home_page._update_result_message(
            {"status": "success", "kind": "full", "result": result}
        )
        assert "تم جلب أحدث البيانات" not in text


# ---------------- تاريخ مش مقروء: يتقال إنه مش مقروء، مش «None يوم» ----------------
def test_unreadable_session_date_is_reported_as_unreadable(caplog, monkeypatch):
    import logging as _logging

    import update_data as ud

    sent = []
    monkeypatch.setattr(ud, "_send_alert", lambda *a, **k: sent.append((a, k)))
    monkeypatch.setattr(
        ud, "_check_and_send_telegram_alerts_blocking", lambda *a, **k: None
    )

    class _Adapter:
        def get_latest_session_date(self):
            return "غير معروف"

        def detect_data_gaps(self):
            return []

    with caplog.at_level(_logging.DEBUG):
        ud._process_update_result_blocking(False, _Adapter())

    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "تعذر قراءة تاريخ آخر جلسة" in text
    assert "None" not in text  # مفيش عدد أيام متحسب من تاريخ مش موجود
    assert "يوم)" not in text  # ومفيش «تحديث متأخر (N يوم)»
    assert "غير معروف" in text  # القيمة الخام اتسجلت مرة واحدة
    # ومفيش تنبيه «بيانات قديمة»: ده عطل قراءة مش سوق قديم
    assert [k for _, k in sent if k.get("kind") == "stale_data"] == []
