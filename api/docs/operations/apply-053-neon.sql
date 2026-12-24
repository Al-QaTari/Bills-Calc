-- 053 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no meta-commands,
-- no node. It is the same statements as api/sql/053_sale_commission.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is applied
-- and nothing is recorded.
--
-- Safe to paste as plain text: no meta-commands, no client-side variables, the only
-- dollar-quoting is the `do $$ ... $$` block below, and it ends with `commit;`.
--
-- The checksum is the SHA-256 of api/sql/053_sale_commission.sql's bytes (UTF-8, LF,
-- no normalisation). If a different checksum is already recorded for this version the
-- block RAISES instead of overwriting it, and the runner will refuse it too.
--
-- Apply this BEFORE deploying the Worker and the Python side that read sale_fee.

begin;

-- The ledger table, if this database has never been recorded before (the runner
-- creates it, api/src/migrations.ts:81). Same definition, so a later run of the
-- runner finds the table it expects instead of a second one.
create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 053 again. It would be harmless (every statement above is idempotent) but the
-- ledger would stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'b561dd5fd809d3e29bc4bb7d520d5f597bd59546bb8aaac6eca4d3a099072c15';
begin
  select checksum into recorded from schema_migrations where version = '053_sale_commission.sql';
  if recorded is not null and recorded <> expected then
    raise exception '053 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('053_sale_commission.sql', expected);
  end if;
end $$;

commit;
