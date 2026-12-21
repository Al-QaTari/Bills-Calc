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


@pytest.mark.ui
@pytest.mark.asyncio
async def test_hero_offset_survives_a_full_rerun(browser_page):
    """كارت البطل ما بيتحركش لفوق بعد أي rerun كامل.

    كان بيطلع 16px لفوق لأن خانة شاشة التغطية كانت بتختفي بعد أول تشغيل،
    فالكارت كان بيدخل تحت شريط Streamlit (فتح اللوحة السرية كان بيوريه مقصوص).
    فلتر "آخر 30 يوم" في البيانات التاريخية بره أي fragment، فالضغط عليه بيعمل
    rerun كامل زي تسجيل الدخول للوحة.
    """
    await browser_page.goto(STREAMLIT_APP_URL, timeout=30000)
    hero = browser_page.locator(".light-hero-card")
    await expect(hero).to_be_visible(timeout=30000)
    # شاشة التغطية (bc-boot) بتتقفل لما الصفحة تثبت، وبتحتاج وقت أطول لما يكون في
    # بيانات في المحفظة. القياس قبل ما تتقفل كان بياخد مكان الكارت وهي التغطية لسه
    # في مكانها، فالاختبار كان بيقارن 240 بـ 72 ويقول إن الكارت اتحرك - والكارت
    # مااتحركش، التغطية هي اللي كانت لسه على الشاشة. بنستنى الإشارة بتاعتها.
    await browser_page.wait_for_function(
        "() => document.documentElement.classList.contains('bc-booted')",
        timeout=30000,
    )
    await browser_page.wait_for_timeout(1200)
    top_abs = (
        # من غير اسم التاج: Streamlit 1.68 غيّر الحاوية من section لـ main، والمحدد
        # بالتاج بقى null فالبطاقة كانت تتقاس وهي متزحزحة بعد الـrerun
        "el => { const m = document.querySelector('[data-testid=\"stMain\"]');"
        " return Math.round(el.getBoundingClientRect().top + (m ? m.scrollTop : 0)); }"
    )
    before = await hero.evaluate(top_abs)
    assert before > 0

    await browser_page.get_by_text("خيارات العرض والتصفية").first.click()
    option = browser_page.locator(
        'label[data-testid="stRadioOption"]', has_text="آخر 30 يوم"
    ).first
    await option.click()
    await browser_page.wait_for_timeout(8000)
    await browser_page.evaluate(
        "() => { const m = document.querySelector('[data-testid=\"stMain\"]');"
        " if (m) { m.scrollTop = 0; } window.scrollTo(0, 0); }"
    )
    await browser_page.wait_for_timeout(800)
    after = await hero.evaluate(top_abs)
    assert after == before
