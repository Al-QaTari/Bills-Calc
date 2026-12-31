-- 067: the purge's per-table counts, read where the rows are visible.
--
-- POST /v1/admin/accounts/{id}/purge counted the customer's rows inside the
-- transaction whose app.account_id is the ADMIN's. 002, 011, 015, 026 and 027 took
-- the admin exemption off seven of the nine tables it counted, so under those
-- policies the count saw nothing: the answer said "0 bills" while the cascade
-- deleted every one of them, and the panel reported a deletion that removed nothing
-- when it had removed everything.
--
-- This count is not a customer read. It is the admin panel's own report of what it
-- just deleted, and it has to see the rows whatever the policies say. Same
-- instrument as admin_client_stats and the narrow functions in 027: security
-- definer, one argument, one answer, and no way for the caller to widen it.
--
-- The labels are the JSON keys the handler returns; keep them in step with
-- PURGE_TABLES in api/src/handlers/admin.ts.
do $$
begin
  -- A database that has not run the migrations this function counts on is a real
  -- state: the Worker deploys before the SQL is pasted into the Neon editor. On one
  -- of those the function is not created here, and the handler below checks for it
  -- before calling, so the purge still works and simply reports no counts.
  if to_regclass('public.tbill_purchases') is null
     or to_regclass('public.sessions') is null
     or to_regclass('public.access_codes') is null
     or to_regclass('public.notifications') is null
     or to_regclass('public.subscription_log') is null
     or to_regclass('public.telegram_link_codes') is null
     or to_regclass('public.deleted_bill_exports') is null
     or to_regclass('public.calc_last_run') is null
     or to_regclass('public.snapshot_generation') is null then
    return;
  end if;

  execute $fn$
    create or replace function purge_account_counts(p_account uuid)
    returns jsonb
    language sql
    stable
    security definer
    set search_path = public, pg_temp
    as $body$
      select jsonb_build_object(
        'bills',              (select count(*) from tbill_purchases      where account_id = p_account),
        'sessions',           (select count(*) from sessions             where account_id = p_account),
        'accessCodes',        (select count(*) from access_codes         where account_id = p_account),
        'notifications',      (select count(*) from notifications        where account_id = p_account),
        'subscriptionLog',    (select count(*) from subscription_log     where account_id = p_account),
        'telegramLinkCodes',  (select count(*) from telegram_link_codes  where account_id = p_account),
        'deletedBillExports', (select count(*) from deleted_bill_exports where account_id = p_account),
        'calcLastRun',        (select count(*) from calc_last_run        where account_id = p_account),
        'snapshotGeneration', (select count(*) from snapshot_generation  where account_id = p_account)
      )
    $body$
  $fn$;

  execute 'revoke all on function purge_account_counts(uuid) from public';

  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    execute 'grant execute on function purge_account_counts(uuid) to bills_api';
  end if;
end $$;
