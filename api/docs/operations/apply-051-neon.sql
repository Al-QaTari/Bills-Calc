-- 051 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/051_delete_trashed_bill.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 051 adds `delete_trashed_bill`, the function behind the trash's permanent delete.
-- Without it that button answers 500: the route calls a function that does not exist.
-- Function only, no table change, no lock.
--
-- The checksum below is the SHA-256 of api/sql/051_delete_trashed_bill.sql's bytes (UTF-8, LF, no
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

-- 051: a trashed bill can be deleted for good, by the customer who owns it.
--
-- Until now the trash had one action, «استعادة», and nothing else: a bill the
-- customer wanted gone stayed for thirty days and then a cron removed it, and the
-- admin page kept counting it until then. His decision, 23 December: every customer
-- may delete his own trashed bill permanently, with a confirmation that says it
-- cannot be undone.
--
-- A function and not a statement in the Worker, for the reason 021 documents: the
-- API role runs under row-level security with `app.account_id` set per transaction,
-- and a delete that depends on that setting can silently match zero rows. Security
-- definer, one account, one id, and the row must already be in the trash - a live
-- bill is never reachable from here, whatever the caller sends.
--
-- Returns true when a row was removed. The caller turns false into a 404, so a
-- second tap or another account's id answers the same way: "not in the trash".
create or replace function delete_trashed_bill(p_account uuid, p_bill_id integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  removed integer;
begin
  if p_account is null or p_bill_id is null then
    return false;
  end if;

  delete from tbill_purchases
   where id = p_bill_id
     and account_id = p_account
     and deleted_at is not null;

  get diagnostics removed = row_count;
  return removed > 0;
end
$$;

revoke all on function delete_trashed_bill(uuid, integer) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function delete_trashed_bill(uuid, integer) to bills_api;
  end if;
end $$;

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 051 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'bbeb9636a0bf1d089a3ab58cf4b718c18c802e793772a02d782f9be3723f9cd3';
begin
  select checksum into recorded from schema_migrations where version = '051_delete_trashed_bill.sql';
  if recorded is not null and recorded <> expected then
    raise exception '051 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('051_delete_trashed_bill.sql', expected);
  end if;
end $$;

commit;
