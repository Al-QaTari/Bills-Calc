# ui/help_page.py
from textwrap import dedent

import streamlit as st


def render_help_page():
    """Renders the professional and modern help page with expanded content."""

    st.markdown('<div class="help-page-content">', unsafe_allow_html=True)

    with st.expander("🔍 ما هي أذون الخزانة؟", expanded=False):
        st.markdown(
            dedent("""
            <span class='text-primary'>أذون الخزانة</span> هي أداة استثمارية حكومية قصيرة الأجل تصدرها وزارة المالية وتطرحها البنوك نيابة عن الحكومة لجمع سيولة من السوق المحلي.
            <br><br>
            <b>مميزات أذون الخزانة:</b>
            <ul>
                <li>🔒 <span class='text-success'>أمان مرتفع</span>: مضمونة من الحكومة المصرية.</li>
                <li>💸 <span class='text-warning'>عائد تنافسي</span>: غالبًا أعلى من الودائع البنكية.</li>
                <li>🔄 <span class='text-info'>سيولة عالية</span>: يمكن بيعها في أي وقت قبل الاستحقاق.</li>
                <li>🏦 <span class='text-purple'>متاحة عبر البنوك</span>: يمكنك شراؤها من معظم البنوك المحلية.</li>
                <li>⏳ <span class='text-cyan'>آجال متنوعة</span>: 3 أشهر، 6 أشهر، 9 أشهر، 12 شهرًا.</li>
            </ul>
            <br>
            <b>كيف تعمل؟</b><br>
            تشتري أذون الخزانة بسعر أقل من قيمتها الاسمية (مثلاً تدفع 95,000 جنيه لتحصل على 100,000 جنيه عند الاستحقاق)، والفرق هو العائد.
            <br><br>
            <b>مثال عملي:</b><br>
            إذا اشتريت أذون خزانة بقيمة اسمية 100,000 جنيه لمدة 6 أشهر بسعر شراء 95,000 جنيه، ستحصل على 100,000 جنيه عند الاستحقاق، أي أن العائد هو 5,000 جنيه خلال 6 أشهر.
                """),
            unsafe_allow_html=True,
        )

    with st.expander("الأسئلة الشائعة ❓", expanded=False):
        st.markdown(
            dedent("""
            <ul>
                <li><b>ما هو الحد الأدنى لشراء أذون الخزانة؟</b><br>الحد الأدنى عادة 25,000 جنيه، ويختلف من بنك لآخر.</li>
                <li><b>هل يمكن بيع الأذون قبل الاستحقاق؟</b><br>نعم، يمكن بيعها في السوق الثانوي عبر البنك.</li>
                <li><b>هل العائد ثابت أم متغير؟</b><br>العائد ثابت منذ الشراء حتى الاستحقاق.</li>
                <li><b>هل هناك ضرائب على الأذون؟</b><br>نعم، تُخصم ضريبة بنسبة 20% من العائد.</li>
                <li><b>كيف أتابع نتائج المزادات الجديدة؟</b><br>من خلال موقع البنك المركزي أو التطبيق مباشرة.</li>
                <li><b>هل يمكن الشراء للأبناء أو القصر؟</b><br>نعم، عبر حسابات باسمهم في البنك.</li>
                <li><b>ما الفرق بين أذون وسندات الخزانة؟</b><br>الأذون قصيرة الأجل (حتى سنة)، السندات أطول من سنة.</li>
            </ul>
                """),
            unsafe_allow_html=True,
        )

    with st.expander("💡 نصائح للاستثمار الآمن في أذون الخزانة", expanded=False):
        st.markdown(
            dedent("""
            <ul>
                <li>قارن بين عوائد الأذون المختلفة واختر الأنسب لأهدافك.</li>
                <li>تأكد من مراجعة الشروط مع البنك قبل الشراء.</li>
                <li>احتفظ بسجل لمواعيد الاستحقاق لتجنب فقدان العائد.</li>
                <li>استثمر جزءًا من مدخراتك فقط، ووزع استثماراتك.</li>
                <li>تابع نتائج المزادات بانتظام للحصول على أفضل العوائد.</li>
            </ul>
                """),
            unsafe_allow_html=True,
        )

    with st.expander("🔗 مصادر وروابط رسمية"):
        st.markdown(
            dedent("""
            <ul>
                <li><a href="https://mof.gov.eg/ar/archive/treasuryBills/general/%D8%A3%D8%B0%D9%88%D9%86%20%D8%A7%D9%84%D8%AE%D8%B2%D8%A7%D9%86%D8%A9" target="_blank" rel="noopener noreferrer">أسعار أذون الخزانة (وزارة المالية)</a></li>
                <li><a href="https://www.cbe.org.eg/ar/monetary-policy" target="_blank" rel="noopener noreferrer">السياسة النقدية للبنك المركزي</a></li>
                <li><a href="https://www.cbe.org.eg/ar/monetary-policy/mpc-meetings-schedule" target="_blank" rel="noopener noreferrer">لجنة السياسة النقدية</a></li>
                <li><a href="https://github.com/Al-QaTari/Bills-Calc" target="_blank" rel="noopener noreferrer">صفحة المشروع على GitHub</a></li>
            </ul>
                """),
            unsafe_allow_html=True,
        )

    st.markdown("</div>", unsafe_allow_html=True)
