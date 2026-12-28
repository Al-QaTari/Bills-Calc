-- 055 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/055_security_definer_grants.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 055 revokes the default PUBLIC execute on the two security-definer functions
-- (`write_notification` from 052 and `admin_client_stats` from 050), so only the
-- service roles can call them. Nothing breaks if it is missing - which is the point:
-- no test and no screen would ever say it was skipped. Run it after 052; it is
-- guarded on to_regprocedure, so it is safe either way.
--
-- The checksum below is the SHA-256 of api/sql/055_security_definer_grants.sql's bytes (UTF-8, LF, no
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

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 055 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'c8eb1b38f81167f8712656e12d118a783aea5308799ba5c56f767bd12afa5baa';
begin
  select checksum into recorded from schema_migrations where version = '055_security_definer_grants.sql';
  if recorded is not null and recorded <> expected then
    raise exception '055 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('055_security_definer_grants.sql', expected);
  end if;
end $$;

commit;
