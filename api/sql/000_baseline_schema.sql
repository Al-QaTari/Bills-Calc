-- 000: the two tables and the one role that nothing else in this directory creates.
--
-- Every migration from 002 onward alters or grants on objects it assumes exist:
-- `tbill_purchases`, `cbe_t_bills` and the `bills_api` role. None of them was ever
-- created here. `tbill_purchases` was created at runtime by the Python app
-- (ledger.py's `metadata.create_all`) until patch 18 removed that, `cbe_t_bills` is
-- still created at runtime by postgres_manager.py's `_init_db`, and `bills_api` was
-- created by hand in the Neon console, which 002 records in a comment.
--
-- The result on his database is invisible, because both tables and the role are
-- already there. On an empty database it is fatal: 009, 010, 013, 014, 021, 024,
-- 028, 029 and 032 stop at "relation does not exist", and 026 and 027 stop without
-- the role. A fresh environment, a staging clone or a restore could not be built
-- from this directory at all.
--
-- So this file exists for one purpose: a cold install reaches the end of the chain
-- with nothing failing. It is written to be a NO-OP on his database, and it must
-- stay one - every statement is `if not exists` or guarded on pg_roles, and nothing
-- here adds a column, constraint or policy to a table that already exists. The
-- shapes below are the ones the later files alter, taken from those files and from
-- the code that created the tables (postgres_manager.py:103 for cbe_t_bills), not a
-- newer shape invented here. In particular `tbill_purchases` is created WITHOUT
-- account_id, version, updated_at, applied_fee_settings, deleted_at and
-- idempotency_key: 002, 013, 014 and 024 add those, and duplicating them here would
-- make the file that adds them a no-op on a cold install and hide a real difference
-- between the two databases.

-- 1. tbill_purchases, before 002 made it per-account.
create table if not exists tbill_purchases (
  id integer primary key,
  created_on date not null,
  face_value double precision not null,
  yield_rate double precision not null,
  tenor_days integer not null,
  tax_rate double precision not null,
  purchase_price double precision not null,
  gross_return double precision not null,
  tax_amount double precision not null,
  issue_date date not null,
  maturity_date date not null,
  purchase_fee double precision,
  redemption_fee double precision,
  custody_fee double precision,
  fees_confirmed boolean not null default false,
  actual_purchase_debit_date date,
  actual_purchase_debit double precision,
  actual_credit_date date,
  actual_tax_debit double precision,
  actual_fees double precision,
  note text,
  sold_on date,
  sale_price double precision,
  sale_tax double precision,
  sale_net double precision,
  actual_proceeds double precision,
  alerted_on date,
  alert_stage integer,
  confirmed_fields text
);

-- 2. cbe_t_bills, exactly as postgres_manager.py creates it (columns, types and the
--    primary key). 002 grants SELECT on it and 009 indexes session_date and tenor.
--    The API reads only tenor, session_date and "yield"; the other columns are here
--    because the scraper writes them and a cold install should be able to run it.
--    `issue_date` is added to an existing table by backfill_history.py:627, so it is
--    deliberately absent here: the same script adds it on a cold install.
create table if not exists cbe_t_bills (
  tenor integer not null,
  "yield" real not null,
  session_date text not null,
  scrape_date timestamptz not null,
  primary key (tenor, session_date)
);

-- 3. The API role. 002's comment says to create it in the Neon console with the
--    password chosen there; that stays true for the password. What cannot stay in a
--    console is the role's existence, or a cold install has nothing for 002, 004,
--    010, 026 and 027 to grant to.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'bills_api') then
    create role bills_api login;
  end if;
end $$;

-- 4. `usage on schema public` is the other half of 002's console step, and without
--    it every grant above and below is unreachable: since PostgreSQL 15 the public
--    schema no longer grants to PUBLIC. Re-running it is harmless.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant usage on schema public to bills_api;
  end if;
end $$;

-- What this file does NOT do, on purpose:
--   - no password for bills_api (console, never the repository);
--   - no row-level security (002 enables it and writes the policies);
--   - no id sequence for tbill_purchases (010 creates one if the column has none,
--     which is exactly the cold-install case);
--   - no data.
