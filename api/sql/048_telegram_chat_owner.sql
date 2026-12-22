-- 048: المحادثة المربوطة بحساب تاني كانت بتخلّي تيليجرام يعيد المحاولة للأبد.
--
-- المشكلة (row 44): الويبهوك بيحجز الكود ثم بيسأل: المحادثة دي مربوطة بحساب تاني؟
-- السؤال ده كان `select ... from accounts where telegram_chat_id = $1` جوه ترانزاكشن
-- الحساب اللي الكود بتاعه، وسياسة 004 بتخفي كل صف تاني. فالنتيجة دايمًا "مش مربوطة"،
-- وبعدها `update accounts set telegram_chat_id` يصطدم بالفهرس الفريد
-- accounts_telegram_chat_id_key (045) بـ23505. الترانزاكشن كله بيرجع، ومنه حجز
-- الكود، فالكود ما بيتحرقش، وتيليجرام بيعيد نفس التحديث - كل مرة بنفس الفشل.
--
-- الإصلاح على مرحلتين: سؤال "مين صاحب المحادثة" بقى دالة SECURITY DEFINER صغيرة
-- بتقرا العمود بس وتتجاوز RLS لأنها ملك مالك الجداول (زي 016 و017)، والويبهوك
-- بيحجز الكود في الحالتين: لو المحادثة لحد تاني، الكود بيتحرق وبيتبعت للمحادثة
-- رسالة تقول السبب، والرد 200 فتيليجرام ما بيعيدش.
--
-- آمن لإعادة التنفيذ.

create or replace function app_telegram_chat_owner(chat_id text)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select id from accounts
   where telegram_chat_id = chat_id
   limit 1
$$;

revoke all on function app_telegram_chat_owner(text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function app_telegram_chat_owner(text) to bills_api;
  end if;
end $$;

comment on function app_telegram_chat_owner(text) is
  'Which account owns this Telegram chat, across accounts (row 44). Answers the one question the webhook cannot ask under row-level security.';
