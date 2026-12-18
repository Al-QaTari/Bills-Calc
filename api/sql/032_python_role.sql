-- 032: a role for the Python side, so it stops connecting as the table owner.
--
-- sql/002 says it in its own words: the Python app connects as the owner, and the
-- owner is exempt from row-level security, so every policy in 002, 004, 026 and 027
-- protects the Worker and not the Streamlit app. A single missed filter there
-- shows one customer's ledger to another, and nothing in the database says no.
--
-- This file creates a role that can do exactly what the Python app does and
-- nothing else: read and write the three tables it touches, no DELETE, no DDL,
-- no ownership. It deliberately does NOT set a password - that belongs in the Neon
-- console where he types it, not in a file in the repository - and it is created
-- NOLOGIN so that nothing can connect with it until he says so.
--
-- Two things must be true on the Python side before this role is usable, and both
-- are outside this repository's API: the connection has to set app.account_id for
-- every transaction (otherwise the policies below match nothing and the app reads
-- zero rows), and ledger.py:456's `metadata.create_all` plus update_data.py:156's
-- `CREATE TABLE IF NOT EXISTS sent_alerts` have to stop running, because this role
-- has no CREATE. That is the point of the change, not a side effect: an app that
-- can create tables can also drop them.
--
-- Apply order: this file, then he creates the password in the console, then the
-- Python deployment switches POSTGRES_URI to the new role. Not before.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'bills_py') then
    create role bills_py nologin;
  end if;
end $$;

-- The schema, but no right to create in it.
grant usage on schema public to bills_py;
revoke create on schema public from bills_py;

-- Exactly what the Python app does today: read and write bills, read and update
-- its account row (notification preferences), read and write the alert dedupe
-- table. No DELETE anywhere - the Python side has no delete statement - and no
-- ownership.
grant select, insert, update on tbill_purchases to bills_py;
grant select, update on accounts to bills_py;

-- sent_alerts is created by the Python side (update_data.py), not by a migration
-- here, so on a database that has never run that script there is nothing to grant
-- on and this file must not fail over it.
do $$
begin
  if exists (select 1 from pg_class where relkind = 'r' and relname = 'sent_alerts') then
    grant select, insert, update on sent_alerts to bills_py;
  end if;
end $$;

-- The id column is a serial, so an insert needs the sequence. Guarded because the
-- table is created by the Python side and a database where it was made by hand has
-- no sequence to grant on.
do $$
begin
  if exists (select 1 from pg_class where relkind = 'S' and relname = 'tbill_purchases_id_seq') then
    grant usage, select on sequence tbill_purchases_id_seq to bills_py;
  end if;
end $$;

-- Policies are role-scoped: a policy written `to bills_api` says nothing about
-- bills_py, and a table with RLS enabled and no policy for a role returns zero
-- rows to it. So the same predicate is repeated for the new role, minus the admin
-- clause it must never have.
drop policy if exists tbill_purchases_py on tbill_purchases;
create policy tbill_purchases_py on tbill_purchases
  for all to bills_py
  using (account_id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);

drop policy if exists accounts_py on accounts;
create policy accounts_py on accounts
  for all to bills_py
  using (id = nullif(current_setting('app.account_id', true), '')::uuid)
  with check (id = nullif(current_setting('app.account_id', true), '')::uuid);

-- sent_alerts has no account_id and is not under RLS: it is a dedupe table keyed by
-- an alert hash, shared by the whole deployment. Its protection is the grant, not
-- a policy, which is why it gets none here.
