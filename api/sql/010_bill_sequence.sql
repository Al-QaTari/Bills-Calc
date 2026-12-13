-- All writers which use the column default or next_bill_id share one sequence.
-- Preserve a pre-existing serial/identity sequence if the database has one.
-- Run with bill writes stopped until the transaction completes.
begin;
lock table tbill_purchases in share row exclusive mode;
do $$
declare
  sequence_name regclass;
  high_water bigint;
  current_sequence_value bigint;
begin
  sequence_name := pg_get_serial_sequence('public.tbill_purchases', 'id')::regclass;
  if sequence_name is null then
    create sequence if not exists public.tbill_purchases_id_seq as integer;
    alter sequence public.tbill_purchases_id_seq owned by public.tbill_purchases.id;
    alter table public.tbill_purchases alter column id
      set default nextval('public.tbill_purchases_id_seq'::regclass);
    sequence_name := 'public.tbill_purchases_id_seq'::regclass;
  end if;
  select coalesce(max(id), 0) into high_water from public.tbill_purchases;
  execute format('select last_value from %s', sequence_name) into current_sequence_value;
  perform setval(sequence_name, greatest(high_water, current_sequence_value), true);
end $$;

create or replace function next_bill_id() returns integer
language sql volatile security definer set search_path = public
as $$ select nextval(pg_get_serial_sequence('public.tbill_purchases', 'id')::regclass)::integer $$;

revoke all on function next_bill_id() from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function next_bill_id() to bills_api;
  end if;
end $$;
commit;
