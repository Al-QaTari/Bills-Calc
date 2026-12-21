-- 042: البوابة اللي بتقفل سطح العملاء لازم تقفل تنبيهاتهم كمان.
--
-- البند 7 في القائمة: `alert_fanout.recipients` بتبعت لكل حساب عنده محادثة، مهما
-- كانت حالة البوابة (`app_settings.multi_account_enabled`). يعني لما البوابة مقفولة
-- - الإصدار اللي لسه مافيهوش عملاء - أي حساب عميل موجود في الجدول كان بياخد تنبيهات
-- السوق والاستحقاق على تيليجرام، وده بالظبط اللي البوابة موجودة تمنعه.
--
-- القراءة هنا بدالة security definer، زي 041: دور الموقع (`bills_py`) ماعندوش صلاحية
-- على `app_settings`، وسياسة `app_settings_read` في 039 مخصصة لدور الـ API.
--
-- القاعدة: أي تعذّر في القراءة = مقفولة. نفس قاعدة gate.ts: بوابة مش مقروءة مش
-- مفتوحة. النتيجة إن التنبيهات تروح لصاحب البرنامج بس، مش لكل العملاء.

create or replace function customer_gate_open()
returns boolean
language sql
stable
security definer
-- مسار بحث ثابت، زي 041: من غيره الدالة بتتنفذ بمسار اللي بيناديها.
set search_path = public, pg_temp
as $$
    select coalesce(
        (select value from app_settings where key = 'multi_account_enabled'),
        '0'
    ) = '1'
$$;

revoke all on function customer_gate_open() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    grant execute on function customer_gate_open() to bills_py;
  end if;
end $$;

comment on function customer_gate_open() is
    'True when the customer surface is open. Read by the Python alert fan-out so a closed gate also closes customer alerts.';
