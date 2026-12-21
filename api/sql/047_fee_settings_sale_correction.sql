-- تصحيح عمولة البيع على قاعدة قديمة: النسخة الأولى من الترحيل كانت بتحط نسبة
-- ٠٫٠٥٪ وحد أدنى ٥٠، والجدول الصح هو سطر البنك الأهلي الواحد للشراء والبيع:
-- ٢٫٥ في المية ألف (٠٫٠٠٢٥٪) بحد أقصى ١٠٠٠ ومفيش حد أدنى.
--
-- بنعدّل الصفوف اللي لسه على القيم الافتراضية القديمة بالظبط. أي صف اتغيّر
-- بإيده من شاشة «إعدادات الرسوم» مش بنلمسه، ولا بنلمس اللقطات المحفوظة على
-- الأذون (tbill_purchases.applied_fee_settings).
-- تصحيح صف بتاريخ سريان حالي أو مستقبلي بيحتاج صلاحية تعديل، مش إدخال بس.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant update on bill_fee_settings to bills_api;
    drop policy if exists fees_update on bill_fee_settings;
    create policy fees_update on bill_fee_settings for update to bills_api using (app_is_admin());
  end if;
end $$;

update bill_fee_settings
   set sale_rate = 0.000025,
       sale_min = 0,
       sale_max = 1000
 where sale_rate = 0.0005
   and sale_min = 50
   and sale_max = 1000;
