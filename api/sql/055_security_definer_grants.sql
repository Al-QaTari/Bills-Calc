-- 055: the two security-definer functions answer only to the service roles.
--
-- `write_notification` (052) and `admin_client_stats` (050) are SECURITY DEFINER:
-- they run with the owner's rights, past row-level security, and one of them writes
-- a row for whichever account id it is handed. Both were created without revoking
-- the default EXECUTE, which PostgreSQL grants on a new function to PUBLIC, and
-- PUBLIC means every role in the database, not only the two the API uses.
--
-- Every other security-definer function here already does this: 010 revokes on
-- next_bill_id(), 016 on app_account_id_by_google_sub(), 017 on
-- app_account_id_by_telegram_code(), 018 on expire_lapsed_subscriptions(), 041 on
-- alert_recipients(). These two were the gap.
--
-- What this closes: a connection as any other role - a leaked credential for a
-- role that is not bills_api or bills_py, a psql session, a migration runner -
-- could previously insert a notification into any account, or read every
-- customer's bill count and nominal total. After this file only the two service
-- roles can call either function, and the Worker's routes keep gating on the
-- session's own account or on an admin flag.
--
-- Guarded on to_regprocedure because a database restored from an older dump, or
-- built by hand, may not have the functions yet: a REVOKE on a missing function is
-- an error, and a migration that fails halfway is worse than one that skips.
do $$
begin
  if to_regprocedure('write_notification(uuid, text, text, text, text)') is not null then
    revoke all on function write_notification(uuid, text, text, text, text) from public;
  end if;
  if to_regprocedure('admin_client_stats()') is not null then
    revoke all on function admin_client_stats() from public;
  end if;
end $$;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    if to_regprocedure('write_notification(uuid, text, text, text, text)') is not null then
      grant execute on function write_notification(uuid, text, text, text, text) to bills_api;
    end if;
    if to_regprocedure('admin_client_stats()') is not null then
      grant execute on function admin_client_stats() to bills_api;
    end if;
  end if;
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    if to_regprocedure('write_notification(uuid, text, text, text, text)') is not null then
      grant execute on function write_notification(uuid, text, text, text, text) to bills_py;
    end if;
  end if;
end $$;
