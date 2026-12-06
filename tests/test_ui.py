import subprocess
import sys
import time

import pytest
import requests

# ✅ التخطي على مستوى الملف إذا لم تتوفر المكتبات المطلوبة
try:
    import pytest_asyncio
    from playwright.async_api import async_playwright, expect
except ImportError:
    pytest.skip("تخطي test_ui.py لأن المكتبات غير مثبتة", allow_module_level=True)

STREAMLIT_APP_URL = "http://localhost:8501"


@pytest_asyncio.fixture
async def browser_page():
    async with async_playwright() as p:
        browser = await p.chromium.launch()
        page = await browser.new_page()
        yield page
        await browser.close()


@pytest.mark.ui
@pytest.mark.asyncio
async def test_app_main_title_is_visible(browser_page):
    """
    يتحقق من أن عنوان التطبيق الرئيسي يظهر بشكل صحيح خلال فترة زمنية معقولة.
    """
    await browser_page.goto(STREAMLIT_APP_URL, timeout=30000)

    # استخدام محدد أكثر دقة للوصول إلى العنوان داخل الهيدر
    title_element = browser_page.locator(".light-hero-card h1")

    # زيادة مهلة الانتظار والتأكد من أن النص المتوقع موجود
    await expect(title_element).to_contain_text(
        "حاسبة أذون الخزانة المصرية", timeout=20000
    )
    await expect(title_element).to_be_visible()


@pytest.mark.ui
@pytest.mark.asyncio
async def test_data_center_buttons_exist(browser_page):
    """
    يتحقق من وجود زر التحديث بحالاته الفعلية (مفعل أو معطل).
    ينجح الاختبار إذا وجد الزر بأي من النصين الممكنين له.
    """
    await browser_page.goto(STREAMLIT_APP_URL, timeout=30000)

    # تعريف المحددات للحالات الفعلية للزر بناءً على كود home_page.py
    # الاسم المتاح بقى "تحديث سريع ⚡" و"تشغيل التحديث الشامل 🚀" (الأيقونة في آخر النص)،
    # فبنطابق كلام الزر نفسه من غير الأيقونة عشان الاختبار ما يقعش لو الأيقونة اتحركت.
    # الحالة 1: الزر قابل للضغط
    update_button_enabled = browser_page.get_by_role("button", name="تحديث سريع")
    # الحالة 2: الزر الشامل
    update_button_force = browser_page.get_by_role(
        "button", name="تشغيل التحديث الشامل"
    )

    # التحقق من ظهور أي من الأزرار
    await expect(update_button_enabled.or_(update_button_force).first).to_be_visible(
        timeout=15000
    )


@pytest.mark.ui
def test_app_can_start():
    """
    يشغّل التطبيق على بورت منفصل (8502) ويتأكد إن /healthz بيرد 200.
    لو التطبيق مقامش أو ماتش بسرعة الاختبار بيفشل (مفيش ابتلاع للأخطاء).
    """
    process = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "streamlit",
            "run",
            "app.py",
            "--server.headless",
            "true",
            "--server.port",
            "8502",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        status = None
        deadline = time.time() + 60
        while time.time() < deadline:
            if process.poll() is not None:
                pytest.fail(f"التطبيق وقف بكود خروج {process.returncode}")
            try:
                status = requests.get(
                    "http://localhost:8502/healthz", timeout=3
                ).status_code
                if status == 200:
                    break
            except requests.RequestException:
                pass
            time.sleep(1)
        assert status == 200, "التطبيق مرداش بـ 200 على /healthz خلال 60 ثانية"
        assert process.poll() is None, "التطبيق وقف بعد ما بدأ"
    finally:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
