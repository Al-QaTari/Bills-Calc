-- 021: the trash purge, as a function the Worker can actually run.
--
-- أ٢ says a deleted bill stays recoverable for 30 days and then goes. The daily
-- cron calls purgeExpiredTrash, which ran an unscoped
--   delete from tbill_purchases where deleted_at < now() - interval '30 days'
-- on the bills_api role. That role runs under row-level security, and the policy
-- is account_id = app.account_id(); with no app.account_id set (a cron has no
-- single account), the delete matched zero rows. 002 says so in its own words:
-- "with no setting at all, the same select must return 0, not everything".
-- So the purge reported 0 every night and nothing was ever removed, silently.
--
-- Same shape as 018: one security-definer function that does exactly this, so the
-- owner's rights do the work and the caller cannot widen it. The window is a
-- parameter (default 30) so a future change is one call, not a code change.
--
-- Safe to re-run. Apply before deploying the Worker that calls it.

create or replace function purge_expired_trash(p_days integer default 30)
returns integer
language sql
security definer
set search_path = public
as $$
  with gone as (
    delete from tbill_purchases
     where deleted_at is not null
       and deleted_at < now() - make_interval(days => greatest(p_days, 1))
    returning id
  )
  select count(*)::int from gone
$$;

revoke all on function purge_expired_trash(integer) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function purge_expired_trash(integer) to bills_api;
  end if;
end $$;
