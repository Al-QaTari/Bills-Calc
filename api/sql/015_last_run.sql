-- The last calculation each account ran, kept on the server so it survives a
-- reopened app or a second device. One row per account, overwritten each run.
create table if not exists calc_last_run (
  account_id uuid primary key references accounts(id) on delete cascade,
  kind text not null check (kind in ('primary', 'secondary')),
  inputs jsonb not null,
  result jsonb not null,
  ran_at timestamptz not null default now()
);
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert, update on calc_last_run to bills_api;
    alter table calc_last_run enable row level security;
    drop policy if exists calc_last_run_own on calc_last_run;
    create policy calc_last_run_own on calc_last_run for all to bills_api
      using (account_id = app_account_id()) with check (account_id = app_account_id());
  end if;
end $$;
