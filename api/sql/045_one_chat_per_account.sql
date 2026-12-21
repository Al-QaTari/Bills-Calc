-- 045: محادثة تيليجرام واحدة لحساب واحد، وقاعدة البيانات هي اللي تقولها.
--
-- ربط المحادثة (handlers/telegram.ts) كان بيكتب العمود وبس: أي حسابين يقدروا
-- يشاوروا على نفس المحادثة، ولو الكود اتبعت مرتين في نفس اللحظة الربط كان بيتنفذ
-- مرتين. التحديث بقى بياخد الكود بـ used_at is null (حجز ذري)، والكود بيرفض
-- المحادثة المربوطة لحساب تاني بـ 409 - لكن ده في التطبيق، والقاعدة لازم تقوله كمان.
--
-- فهرس فريد جزئي: الصفوف اللي مالهاش محادثة (NULL) مابتتعارضش، واللي ليها محادثة
-- لازم تكون مختلفة. لو في تكرار موجود بالفعل، الترحيل بيفشل بصوت عالي بدل ما يختار
-- واحد منهم ويكسر التاني بهدوء - والمطلوب وقتها إنه يشوف الصفوف بنفسه:
--   select telegram_chat_id, count(*), array_agg(id)
--     from accounts where telegram_chat_id is not null
--    group by 1 having count(*) > 1;
-- (row 44)

create unique index if not exists accounts_telegram_chat_id_key
  on accounts (telegram_chat_id)
  where telegram_chat_id is not null;

comment on index accounts_telegram_chat_id_key is
  'One Telegram chat belongs to one account (row 44). Linking claims the code atomically and refuses a chat that is already someone else''s.';
