-- أ٢: deleted bills stay recoverable for 30 days, then a scheduled purge removes them.
alter table tbill_purchases add column if not exists deleted_at timestamptz;
create index if not exists tbill_purchases_trash_idx
  on tbill_purchases (account_id, deleted_at desc) where deleted_at is not null;
create index if not exists tbill_purchases_live_idx
  on tbill_purchases (account_id, issue_date desc) where deleted_at is null;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant delete on tbill_purchases to bills_api;
  end if;
end $$;
