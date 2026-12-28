-- 057 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/057_python_role_site_tables.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 057 is the repair for a database where `scripts/sql/python_side_tables.sql` was
-- never run, or ran before the `bills_py` role existed: the site's role has no
-- privileges on `site_login_attempts` and `site_sessions`, so the login counter
-- reads "permission denied" and the portfolio page cannot load. On a cold install
-- this file does nothing and the owner script does the granting.
--
-- The checksum below is the SHA-256 of api/sql/057_python_role_site_tables.sql's bytes (UTF-8, LF, no
-- normalisation). If a different checksum is already recorded for this version the
-- block RAISES instead of overwriting it, and the runner will refuse it too.
--
-- Safe to paste as plain text: no meta-commands, no client-side variables, the only
-- dollar-quoting is the `do $$ ... $$` blocks, and it ends with `commit;`.

begin;

-- The ledger table, if this database has never been recorded before (the runner
-- creates it, api/src/migrations.ts:81). Same definition, so a later run of the
-- runner finds the table it expects instead of a second one.
create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 057: the two site tables the Python role was never actually granted.
--
-- `scripts/sql/python_side_tables.sql` creates `site_sessions` and
-- `site_login_attempts` and grants them to `bills_py` in the same step, and
-- `api/sql/README.md` says why that grant cannot live here: on a cold rollout the
-- owner script has not run yet when these migrations do, so a grant written
-- `if exists` would skip, the migration would record itself as applied, and the site
-- would be unable to write a session with nothing in the output saying why.
--
-- That reasoning still holds and this file does not undo it. What 057 repairs is a
-- database where the owner step was skipped, or ran before the `bills_py` role
-- existed: there the role the site connects as exists, the tables exist, and the
-- grant does not. The site reads `site_login_attempts` for its lockout counter
-- (`site_auth.py`, `failures_since`: `outcome` and `attempted_at`), and a missing
-- grant there is not a wrong number - it is "permission denied" raised through
-- `ledger_auth.require_auth`, which is a page that cannot load. `site_sessions` is
-- the next one to bite: a login that got past the counter fails when it writes the
-- session row.
--
-- Guarded on the role and on both tables, so on a cold install this does nothing at
-- all and the owner script stays the one step that creates and grants together.
-- Idempotent: `grant` is idempotent in Postgres, and a second run changes nothing.
--
-- Same rule as 032 and 056: no DDL, no ownership. Four privileges on two tables, and
-- no row-level security - those tables have none by design (README, "Where the site
-- tables' grants live").

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    -- 1. The lockout counter: the site inserts every attempt, counts the failures,
    --    and clears nothing on a successful login (it writes an 'ok' row instead).
    if exists (select 1 from pg_class where relkind = 'r' and relname = 'site_login_attempts') then
      grant select, insert, update, delete on site_login_attempts to bills_py;
    end if;

    -- 2. The sessions: created on login, read on every request, revoked on logout,
    --    purged once expired.
    if exists (select 1 from pg_class where relkind = 'r' and relname = 'site_sessions') then
      grant select, insert, update, delete on site_sessions to bills_py;
    end if;
  end if;
end $$;

-- Check it before trusting it, connected as bills_py:
--   insert into site_login_attempts (attempt_id, attempted_at, outcome)
--     values ('check-057', extract(epoch from now()), 'fail');
--     must insert, not answer "permission denied".
--   select count(*) from site_login_attempts
--    where outcome = 'fail' and attempted_at >= extract(epoch from now()) - 900;
--     must answer a number. This is the statement the lockout runs.
--   select session_id from site_sessions limit 1;
--     must answer, empty or not, instead of "permission denied".
-- Then delete the row you inserted: delete from site_login_attempts where attempt_id = 'check-057';

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 057 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'f30de56a7edb3f84d295285a50253d40a394909cbd73ea7eaccab0edfed76169';
begin
  select checksum into recorded from schema_migrations where version = '057_python_role_site_tables.sql';
  if recorded is not null and recorded <> expected then
    raise exception '057 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('057_python_role_site_tables.sql', expected);
  end if;
end $$;

commit;
