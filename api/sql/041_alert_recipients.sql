-- 041: قائمة مستلمي التنبيهات كدالة security definer.
--
-- المشكلة اللي الملف ده بيقفلها: سياسة `accounts_py` (032) بتدي دور الموقع
-- (`bills_py`) صف الحساب اللي `app.account_id` بيقول عليه وبس. `alert_fanout`
-- بيقرا `accounts` من نفس المحرك ده عشان يجيب كل حساب عنده محادثة تيليجرام،
-- فالقراءة بترجع صف واحد (صاحب البرنامج) والباقي محجوب بالسياسة. النتيجة: تنبيهات
-- الاستحقاق وصلت لصاحب البرنامج بس، وتنبيهات السوق نفس الحكاية.
--
-- الحل: الدالة دي بتشتغل بصلاحية مالك الجداول (security definer)، فبتقرا الجدول
-- من غير RLS، وبترجع الأعمدة اللي التنبيهات محتاجاها وبس - مش كل صف الحساب، ومش
-- الإيميل ولا الاسم ولا أي مفتاح. الدور ماعندوش صلاحية قراءة الجدول نفسه.
--
-- مكرر التنفيذ آمن: create or replace، والمنح بعدها.

create or replace function alert_recipients()
returns table (
    id text,
    telegram_chat_id text,
    notify_market boolean,
    notify_maturity boolean,
    is_admin boolean
)
language sql
security definer
-- مسار بحث ثابت: من غيره دالة security definer بتتنفذ بمسار اللي بيناديها، وده
-- باب لتنفيذ دالة تانية بنفس الاسم بصلاحية المالك.
set search_path = public, pg_temp
as $$
    select cast(a.id as text) as id,
           a.telegram_chat_id::text as telegram_chat_id,
           coalesce(a.notify_market, true) as notify_market,
           coalesce(a.notify_maturity, true) as notify_maturity,
           coalesce(a.is_admin, false) as is_admin
      from accounts a
     where a.telegram_chat_id is not null
       and a.telegram_chat_id <> ''
       and a.state in ('active', 'readOnly', 'expired')
     order by a.is_admin desc nulls last, a.created_at, a.id
$$;

-- الأعمدة اللي السياسة كانت بتحميها بتفضل محمية: الدالة بترجع صفوف الحسابات اللي
-- ليها محادثة وبس، والدور مابيقدرش يقرا الجدول مباشرة.
revoke all on function alert_recipients() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    grant execute on function alert_recipients() to bills_py;
  end if;
end $$;

comment on function alert_recipients() is
    'Recipient rows for Telegram alerts, read past the accounts_py RLS policy by the table owner. Returns only the columns alert_fanout needs.';
