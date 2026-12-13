create table if not exists bill_fee_settings (
  effective_on date primary key,
  purchase_rate numeric not null check (purchase_rate between 0 and 1),
  redemption_rate numeric not null check (redemption_rate between 0 and 1),
  custody_annual_rate numeric not null check (custody_annual_rate between 0 and 1),
  purchase_cap numeric not null check (purchase_cap between 0 and 10000000),
  redemption_cap numeric not null check (redemption_cap between 0 and 10000000)
);
insert into bill_fee_settings values (date '1900-01-01', .000025, .001, .0002, 1000, 1000)
on conflict do nothing;
alter table tbill_purchases add column if not exists applied_fee_settings jsonb;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert on bill_fee_settings to bills_api;
    alter table bill_fee_settings enable row level security;
    drop policy if exists fees_read on bill_fee_settings;
    create policy fees_read on bill_fee_settings for select to bills_api using (true);
    drop policy if exists fees_write on bill_fee_settings;
    create policy fees_write on bill_fee_settings for insert to bills_api with check (app_is_admin());
  end if;
end $$;
