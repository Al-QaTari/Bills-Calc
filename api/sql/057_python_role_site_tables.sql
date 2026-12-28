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
