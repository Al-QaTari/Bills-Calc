-- Recovery copies, readable only by the account verified by this transaction.
create table if not exists deleted_bill_exports (
  account_id uuid not null references accounts(id) on delete cascade,
  bill_id integer not null,
  deleted_at timestamptz not null default now(),
  row_data jsonb not null,
  primary key (account_id, bill_id, deleted_at)
);
alter table deleted_bill_exports enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert, delete on deleted_bill_exports to bills_api;
    drop policy if exists deleted_exports_owner on deleted_bill_exports;
    create policy deleted_exports_owner on deleted_bill_exports for all to bills_api
      using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
      with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
  end if;
end $$;
