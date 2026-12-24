-- 053: عمولة البيع على الإذن، والصفوف اللي اتباعت قبل كده بتاخدها من جدول الرسوم.
--
-- `sale_net` هو الكاش بعد الضريبة (028)، مش الربح. الربح = الكاش - تمن الشراء -
-- رسم الشراء - الحفظ - عمولة البيع. التلاتة الأولى كانت على الصف، والعمولة لأ: البيع
-- بيسجل السعر والضريبة والصافي بس، والعمولة اللي حاسبة السوق الثانوي حسبتها كانت
-- بتضيع. النتيجة إن ربح الإذن المباع في الواليت كان أعلى من الربح اللي الكارت
-- بيعرضه بنفس العمولة.
--
-- مفيش تغيير في معنى `sale_net` هنا، ومفيش إعادة كتابة لأي مبلغ: العمود الجديد
-- بيوصف العمولة لوحدها. الصفوف اللي اتباعت قبل الترحيل بتاخد عمولة اليوم اللي
-- اتباعت فيه من `bill_fee_settings` (نفس النسبة والحد الأدنى والأقصى اللي الحاسبة
-- بتستخدمهم)، والصفوف اللي هتتباع بعد كده بتتكتب من الـPATCH نفسه.
--
-- آمن لإعادة التشغيل: العمود `if not exists`، والتحديث بيمس الصفوف اللي لسه
-- `sale_fee` بتاعها null بس.

alter table tbill_purchases
  add column if not exists sale_fee double precision;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'tbill_purchases_sale_fee_non_negative'
  ) then
    alter table tbill_purchases
      add constraint tbill_purchases_sale_fee_non_negative
      check (sale_fee is null or sale_fee >= 0);
  end if;
end $$;

-- العمولة = أقل حاجة بين (الاسمية × النسبة) والحد الأقصى، وبسقف سفلي الحد الأدنى -
-- نفس `saleCommission()` في fee-settings.ts، على الرسوم السارية يوم البيع.
update tbill_purchases p
   set sale_fee = (
         select round(
                  least(greatest(p.face_value * s.sale_rate, s.sale_min), s.sale_max)::numeric,
                  2
                )::double precision
           from bill_fee_settings s
          where s.effective_on <= coalesce(p.sold_on, current_date)
          order by s.effective_on desc
          limit 1
       )
 where p.sold_on is not null
   and p.sale_fee is null;

-- Check it before trusting it: a sold row must carry a commission, and no row may
-- carry a negative one.
--   select count(*) from tbill_purchases where sold_on is not null and sale_fee is null;
--   select count(*) from tbill_purchases where sale_fee < 0;
-- Both must return 0.
