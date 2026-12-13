create table if not exists admin_audit (
  id bigint generated always as identity primary key,
  actor_id uuid not null references accounts(id) on delete cascade,
  action text not null,
  target_id uuid references accounts(id) on delete cascade,
  happened_at timestamptz not null default now()
);
alter table admin_audit enable row level security;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant insert on admin_audit to bills_api;
    drop policy if exists admin_audit_actor on admin_audit;
    create policy admin_audit_actor on admin_audit for insert to bills_api
      with check (actor_id = app_account_id() and app_is_admin());
  end if;
end $$;
