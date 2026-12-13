-- 004: row-level security for every per-account table, not just the bills.
--
-- 002 gave tbill_purchases a policy and left accounts, sessions, access_codes and
-- notifications with none: their isolation rested on the Worker remembering to
-- put `where account_id = ...` in every query. One forgotten clause would have
-- served one customer's session list or code to another. These policies make the
-- database refuse it regardless of the query.
--
-- Safe to re-run. Apply after 002 and 003.

-- The account of the request. The Worker sets app.account_id inside every
-- transaction (src/db.ts, withAccount); it cannot be set by a query parameter.
create or replace function app_account_id()
returns uuid
language sql
stable
as $$ select nullif(current_setting('app.account_id', true), '')::uuid $$;

-- Is the caller the admin? Security definer so the lookup does not recurse
-- through the accounts policy it is used by.
create or replace function app_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((select is_admin from accounts where id = app_account_id()), false)
$$;

-- 1. accounts: his own row, plus every row for the admin panel. Writes stay on
--    his own row; the admin paths that change another account go through the
--    Worker's own statements, which run as the same role and are covered by the
--    with-check below for their own row only.
alter table accounts enable row level security;
drop policy if exists accounts_owner on accounts;
create policy accounts_owner on accounts
  for all to bills_api
  using (id = app_account_id() or app_is_admin())
  with check (id = app_account_id() or app_is_admin());

-- 2. sessions, 3. access_codes, 4. notifications: strictly the caller's rows.
alter table sessions enable row level security;
drop policy if exists sessions_owner on sessions;
create policy sessions_owner on sessions
  for all to bills_api
  using (account_id = app_account_id() or app_is_admin())
  with check (account_id = app_account_id() or app_is_admin());

alter table access_codes enable row level security;
drop policy if exists access_codes_owner on access_codes;
create policy access_codes_owner on access_codes
  for all to bills_api
  using (account_id = app_account_id() or app_is_admin())
  with check (account_id = app_account_id() or app_is_admin());

alter table notifications enable row level security;
drop policy if exists notifications_owner on notifications;
create policy notifications_owner on notifications
  for all to bills_api
  using (account_id = app_account_id() or app_is_admin())
  with check (account_id = app_account_id() or app_is_admin());

-- 5. Deleting an account is a real feature (POST /v1/account/delete), so the
--    role needs the grant; 002 gave it select, insert and update only.
grant delete on accounts to bills_api;
