-- 002: the ledger becomes per-account, enforced by the database.
--
-- Apply AFTER 001_accounts.sql and AFTER his account exists (he signs in once).
-- Take a backup first: `db_backup.yml` can be run by hand from the Actions tab.
--
-- Why a separate role: row-level security does not apply to a table's owner, and
-- the Python app connects as the owner (neondb_owner) and must keep reading
-- every row for his own Streamlit wallet. So the Worker gets its own role,
-- `bills_api`, and the policies below apply to that role. Do NOT add
-- `force row level security`: it would subject the owner too and break the
-- Streamlit app.

-- 1. Columns. Additive and safe to re-run.
alter table tbill_purchases
  add column if not exists account_id uuid references accounts(id) on delete cascade,
  add column if not exists version integer not null default 1,
  add column if not exists updated_at timestamptz not null default now();

-- 2. Existing bills are his: he is the only admin account.
update tbill_purchases
   set account_id = (select id from accounts where is_admin order by created_at limit 1)
 where account_id is null;

-- 2b. TRANSITION SAFETY. The Streamlit app inserts bills without an account_id,
--     so until the Python side is updated a trigger fills it in with the admin
--     account. Without this, his own "اشتريت هذا الأذن" button would start
--     failing the moment this migration is applied. Drop the trigger once
--     ledger.py writes account_id itself:
--       drop trigger if exists tbill_default_account on tbill_purchases;
--       drop function if exists tbill_default_account();
--       alter table tbill_purchases alter column account_id set not null;
create or replace function tbill_default_account()
returns trigger
language plpgsql
as $$
begin
  if new.account_id is null then
    select id into new.account_id from accounts where is_admin order by created_at limit 1;
  end if;
  return new;
end
$$;

drop trigger if exists tbill_default_account on tbill_purchases;
create trigger tbill_default_account
  before insert on tbill_purchases
  for each row execute function tbill_default_account();

create index if not exists tbill_purchases_account_maturity_idx
  on tbill_purchases (account_id, maturity_date);
create index if not exists tbill_purchases_account_issue_idx
  on tbill_purchases (account_id, issue_date desc);

-- 3. The API role. Pick the password in the Neon console; it never goes in the repo.
--    Run these two lines in the Neon console (SQL editor), not in this file:
--      create role bills_api login password '<chosen in the console>';
--      grant usage on schema public to bills_api;
grant select, insert, update, delete on tbill_purchases to bills_api;
grant select on cbe_t_bills to bills_api;
grant select, insert, update on accounts to bills_api;
grant select, insert, update, delete on sessions to bills_api;
grant select, insert, update on access_codes to bills_api;
grant select, insert, update on notifications to bills_api;

-- 4. Policies. `app.account_id` is set by the Worker inside every transaction
--    (src/db.ts, withAccount) and cannot be spoofed by a query parameter.
alter table tbill_purchases enable row level security;

drop policy if exists tbill_purchases_owner on tbill_purchases;
create policy tbill_purchases_owner on tbill_purchases
  for all to bills_api
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);

-- 5. The admin's view of customers: totals only, never their bill rows.
--    security definer means it runs as the owner (bypassing the policy above),
--    and it returns nothing but a count and a sum per account.
create or replace function admin_client_stats()
returns table (account_id uuid, bills integer, nominal double precision)
language sql
security definer
set search_path = public
as $$
  select a.id,
         count(b.id)::integer,
         coalesce(sum(b.face_value), 0)::double precision
    from accounts a
    left join tbill_purchases b on b.account_id = a.id
   group by a.id
$$;

grant execute on function admin_client_stats() to bills_api;

-- 6. Check it before trusting it. With the API role connected:
--      set local app.account_id = '<his account id>';
--      select count(*) from tbill_purchases;          -- his bills
--      set local app.account_id = '<another uuid>';
--      select count(*) from tbill_purchases;          -- must be 0
--    And with no setting at all, the same select must return 0, not everything.

-- Rollback (safe, nothing is deleted):
--   drop policy if exists tbill_purchases_owner on tbill_purchases;
--   alter table tbill_purchases disable row level security;
--   alter table tbill_purchases drop column if exists updated_at;
--   alter table tbill_purchases drop column if exists version;
--   drop trigger if exists tbill_default_account on tbill_purchases;
--   drop function if exists tbill_default_account();
--   alter table tbill_purchases drop column if exists account_id;
--   revoke all on tbill_purchases from bills_api;
