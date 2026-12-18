-- 031: the two tables nothing ever emptied.
--
-- `auth_throttle` (006) keeps one row per subject that ever failed a sign-in, and
-- nothing removed them: every address that guessed a code once is still there
-- years later, and the table only grows. `deleted_bill_exports` (011) keeps the
-- recovery copy of every deleted bill forever, although the promise made to the
-- customer is the same 30 days the trash keeps.
--
-- Both purges are security-definer functions, for the reason 018 and 021 exist:
-- `deleted_bill_exports` is under row-level security with a policy of
-- `account_id = app.account_id`, and a cron has no single account, so an
-- unscoped `delete` from the Worker matches zero rows and reports success. That
-- silent zero is exactly how the trash purge did nothing for months.
--
-- The windows are parameters so a future change is one call, not a code change:
-- a throttle row goes once its last failure is older than p_days *and* it is not
-- currently blocked (a live block is never dropped early); a recovery copy goes
-- after p_days, matching the 30 days the trash promises.
--
-- Safe to re-run. Apply before deploying the Worker that calls these.

create or replace function purge_auth_throttle(p_days integer default 7)
returns integer
language sql
security definer
set search_path = public
as $$
  with gone as (
    delete from auth_throttle
     where last_failed_at < now() - make_interval(days => greatest(p_days, 1))
       and (blocked_until is null or blocked_until < now())
    returning subject
  )
  select count(*)::int from gone
$$;

create or replace function purge_expired_bill_exports(p_days integer default 30)
returns integer
language sql
security definer
set search_path = public
as $$
  with gone as (
    delete from deleted_bill_exports
     where deleted_at < now() - make_interval(days => greatest(p_days, 1))
    returning bill_id
  )
  select count(*)::int from gone
$$;

revoke all on function purge_auth_throttle(integer) from public;
revoke all on function purge_expired_bill_exports(integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function purge_auth_throttle(integer) to bills_api;
    grant execute on function purge_expired_bill_exports(integer) to bills_api;
  end if;
end $$;
