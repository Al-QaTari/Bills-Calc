-- عمولة البيع في السوق الثانوي بقت من الإعدادات، زي رسوم الشراء والاستحقاق
-- والحفظ: نسبة، وحد أدنى، وحد أقصى، وكلها بسريان من تاريخ.
alter table bill_fee_settings
  add column if not exists sale_rate numeric not null default 0.000025,
  add column if not exists sale_min numeric not null default 0,
  add column if not exists sale_max numeric not null default 1000;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'bill_fee_settings_sale_range'
  ) then
    alter table bill_fee_settings
      add constraint bill_fee_settings_sale_range check (
        sale_rate between 0 and 1
        and sale_min between 0 and 10000000
        and sale_max between 0 and 10000000
        and sale_max >= sale_min
      );
  end if;
end $$;
