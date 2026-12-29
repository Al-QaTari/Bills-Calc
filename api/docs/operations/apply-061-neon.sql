-- 061 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once, after 060. No psql, no
-- meta-commands, no node. It is the same statements as
-- api/sql/061_grant_delete_notifications.sql, followed by the ledger row, inside one
-- transaction.
--
-- The checksum below is the SHA-256 of api/sql/061_grant_delete_notifications.sql's
-- bytes (UTF-8, LF, no normalisation).
--
-- Apply it before the Worker whose clear route deletes: without the grant the route
-- answers `permission denied for table notifications`, which the Worker reports as
-- a 500.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 061: the delete that «مسح الكل» needs.
--
-- `002_ledger_multi_account.sql` granted bills_api select, insert and update on
-- `notifications` and never delete, because nothing deleted a notification then:
-- «مسح» only set read_at. The clear route deletes rows, so in production every
-- call answered `permission denied for table notifications` and the Worker turned
-- that into a 500 - the button did nothing and then said the server had failed.
--
-- The pglite tests could not catch it: they run as the owner of the table, and an
-- owner has every privilege whatever the grants say. The row policy is already
-- `for all` (026), so the grant is the only missing piece.
--
-- Safe to re-run. Apply before deploying a Worker whose clear route deletes.

grant delete on notifications to bills_api;

do $$
declare
  recorded text;
  expected constant text := '03478153cf0fcccd0d7633ab4e0d8dd166da28e5641134c743bce243f51e2559';
begin
  select checksum into recorded from schema_migrations where version = '061_grant_delete_notifications.sql';
  if recorded is not null and recorded <> expected then
    raise exception '061_grant_delete_notifications.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('061_grant_delete_notifications.sql', expected);
  end if;
end $$;

commit;
