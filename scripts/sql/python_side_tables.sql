-- الجداول اللي بايثون بيملكها، منفصلة عن ترحيلات الـAPI.
--
-- ليه الملف ده موجود: من 2026-12-17 التطبيق مابينشئش جداول وقت التشغيل. دور قاعدة
-- بايثون الجديد (`bills_py`) ماعندوش CREATE عن قصد، والإنشاء وقت التشغيل كان بيخفي
-- أي ترحيل ناقص لحد ما استعلام يفشل في نص الليل. المخطط بقى ملك الترحيلات، والتطبيق
-- بيفحصه وبيقف برسالة واضحة لو ناقص.
--
-- التنفيذ مرة واحدة، بمالك الجداول (نفس اللي بيعمل ترحيلات api/sql):
--   psql "$POSTGRES_URI" -f scripts/sql/python_side_tables.sql
-- ومكرر التنفيذ آمن: كل جملة IF NOT EXISTS.
--
-- الترتيب في التركيب البارد (مهم):
--   1) ترحيلات api/sql من 001 لحد 037 (دور bills_py بيتعمل فيها).
--   2) الملف ده: بينشئ جداول بايثون ويدّي bills_py صلاحياته عليها في نفس الملف.
--   3) ترحيل 038 وما بعده، وبعدها نشر الـ Worker.
-- السبب: الصلاحيات هنا محروسة على وجود الدور مش على وجود الجداول. لو كانت في ترحيل
-- الـAPI محروسة على وجود الجداول، أول تركيب بارد كان هيعدّي من غير ما يدّي أي صلاحية
-- (الجداول لسه مش موجودة)، والترحيل يقول "تم" وبعدها bills_py ما يقدرش يكتب جلسة،
-- ومحدش يعرف يدخل الموقع ومفيش رسالة تقول السبب.
--
-- وده سبب إن منح جدولي الجلسات مش في مجلد ترحيلات الـAPI أصلًا: أي منح هناك لازم
-- يكون `if exists`، وفي التركيب البارد السكربت ده ما اشتغلش لسه وقت الترحيلات،
-- فالشرط ما بيلاقي جدول ويسيب المنح ويقول "تم". إنشاء الجداول ومنحها لازم خطوة واحدة،
-- والخطوة دي هي السكربت ده (نفس الجملة في api/sql/README.md، واختبار عند الـAPI
-- بيتأكد من الناحية التانية: بعد الترحيلات bills_py مالوش أي وصول للجدولين).
--
-- الصلاحيات اللي دور الموقع محتاجها بعد كده (بيقراها اللي بيدير القاعدة):
--   - cbe_t_bills:            SELECT
--   - sent_alerts:            SELECT, INSERT
--   - tbill_purchases:        SELECT, INSERT, UPDATE   (الحذف ناعم: UPDATE مش DELETE)
--   - deleted_bill_exports:   INSERT                   (نسخة الاسترداد وقت الحذف الناعم)
--   - accounts:               SELECT, UPDATE
--   - site_sessions / site_login_attempts / site_auth_state: SELECT, INSERT, UPDATE, DELETE

-- 1. جدول العوائد اللي الموقع بيقرا منه (كان بينشئه postgres_manager قبل كده).
CREATE TABLE IF NOT EXISTS "cbe_t_bills" (
    "tenor" INTEGER NOT NULL,
    "yield" REAL NOT NULL,
    "session_date" TEXT NOT NULL,
    "scrape_date" TIMESTAMPTZ NOT NULL,
    PRIMARY KEY ("tenor", "session_date")
);

-- 2. سجل التنبيهات اللي اتبعتت (منع التكرار بين التشغيلات ولوحة الإدارة).
CREATE TABLE IF NOT EXISTS sent_alerts (
    alert_hash VARCHAR(64) PRIMARY KEY,
    sent_at VARCHAR(40)
);

-- 3. حالة التحديث (عداد الفشل المتتالي).
CREATE TABLE IF NOT EXISTS update_state (
    state_key VARCHAR(64) PRIMARY KEY,
    state_value VARCHAR(255),
    updated_at VARCHAR(40)
);

-- 4. نبضة سلسلة السحب (صف واحد، بتقراها شريط الحالة في الموقع).
CREATE TABLE IF NOT EXISTS pipeline_heartbeat (
    id smallint PRIMARY KEY CHECK (id = 1),
    last_gate_run_at timestamptz NOT NULL,
    last_gate_decision text NOT NULL,
    last_gate_reason text
);

-- 5. جلسات الموقع (D-4): صف لكل جلسة، فالإلغاء بيسري على طول ومش محتاج ذاكرة العملية.
CREATE TABLE IF NOT EXISTS site_sessions (
    session_id varchar(64) PRIMARY KEY,
    principal varchar(64) NOT NULL,
    created_at double precision NOT NULL,
    expires_at double precision NOT NULL,
    revoked_at double precision
);
CREATE INDEX IF NOT EXISTS site_sessions_live_idx
    ON site_sessions (expires_at) WHERE revoked_at IS NULL;

-- 6. محاولات الدخول: القفل بيتقرا من هنا، فيعدّي إعادة التشغيل وبروسيس تاني.
CREATE TABLE IF NOT EXISTS site_login_attempts (
    attempt_id varchar(64) PRIMARY KEY,
    attempted_at double precision NOT NULL,
    outcome varchar(16) NOT NULL
);
CREATE INDEX IF NOT EXISTS site_login_attempts_time_idx
    ON site_login_attempts (attempted_at DESC);

-- ملاحظة مقصودة: site_sessions وsite_login_attempts مش مربوطين بحساب ومفيهمش RLS،
-- وده مقبول طول ما الموقع بيخدم حساب واحد (صاحبه)، ومش مقبول لو بقى بيخدم أكتر من
-- حساب.

-- 7. صلاحيات دور الموقع على الجداول اللي الملف ده بينشئها.
-- محروسة على وجود الدور (مش على وجود الجداول): كل الجداول دي اتعملت فوق في نفس
-- الملف، فمفيش حالة "الجدول لسه مش موجود" تخلي المنح يتخطى بصمت في تركيب بارد.
--
-- sent_alerts بالتحديد: ترحيلات الـAPI (032 و035) بتمنح عليه وراء `if exists`، وفي
-- التركيب البارد الجدول مايكونش موجود وقتها (الملف ده بيشتغل بعد الترحيلات)، فالمنح
-- بيتخطى والترحيل يقول "تم". النتيجة: bills_py ما يقدرش يكتب تنبيه، والموقع يفشل عند
-- أول تنبيه، ومفيش رسالة تقول السبب. عشان كده المنح هنا، في نفس خطوة الإنشاء.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bills_py') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON site_sessions TO bills_py';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON site_login_attempts TO bills_py';
        EXECUTE 'GRANT SELECT ON cbe_t_bills TO bills_py';
        EXECUTE 'GRANT SELECT, INSERT ON sent_alerts TO bills_py';
        EXECUTE 'GRANT SELECT ON pipeline_heartbeat TO bills_py';
    ELSE
        RAISE NOTICE 'دور bills_py مش موجود: نفّذ ترحيلات api/sql (032) الأول، وبعدها الملف ده.';
    END IF;
END
$$;
