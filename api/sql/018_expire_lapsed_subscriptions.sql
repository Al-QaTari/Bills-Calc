-- 018: the daily sweep that turns a lapsed subscription into 'expired'.
--
-- CONTRACT.md promises that an account whose paid_until has passed is expired.
-- Until now only the admin's own writes (PATCH subscription, resume) ever set
-- that state, so a customer whose month ran out kept working until somebody
-- touched the account by hand. src/handlers/auth.ts now refuses the request on
-- the date itself; this function is the stored half of the same rule, run by the
-- Worker's daily cron so the admin panel and the database agree.
--
-- It is a security-definer function on purpose. The Worker's role (bills_api)
-- cannot see another account's row through the accounts policy without a
-- transaction that carries that account id, and a sweep has no single account to
-- carry: it runs once for everyone. The function does exactly one thing, takes
-- the date from the caller (so the Cairo day is the caller's, not the server's
-- UTC day), and never returns a row of anybody's data - only how many it moved.
--
-- Safe to re-run. Apply before deploying the Worker that calls it.

create or replace function expire_lapsed_subscriptions(p_today date)
returns integer
language sql
security definer
set search_path = public
as $$
  with lapsed as (
    update accounts
       set state = 'expired'
     where state = 'active'
       -- His own account is never lapsed by date: it is created with no
       -- paid_until, and locking the operator out of his own app would be a
       -- self-inflicted outage. A date he sets on himself is not enforced.
       and is_admin = false
       and paid_until is not null
       and paid_until < p_today
    returning id
  )
  select count(*)::int from lapsed
$$;

revoke all on function expire_lapsed_subscriptions(date) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function expire_lapsed_subscriptions(date) to bills_api;
  end if;
end $$;
