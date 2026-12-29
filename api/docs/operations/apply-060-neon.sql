-- 060 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once, after 059. No psql, no
-- meta-commands, no node. It is the same statements as
-- api/sql/060_phone_alert_test.sql, followed by the ledger row, inside one
-- transaction.
--
-- The checksum below is the SHA-256 of api/sql/060_phone_alert_test.sql's bytes
-- (UTF-8, LF, no normalisation).
--
-- Apply it before the Worker that reads the column: snapshot.ts selects
-- phone_alert_test_ok_at, and a Worker ahead of this file answers with the
-- «never tested» default instead of failing the whole snapshot (the read tolerates
-- the missing column), but the stamp would not be recorded until this runs.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- «جرّب الآن» is a first-run confirmation, not a permanent button.
--
-- His words, 28 December: the test notification arrived, and the button should
-- then go away and stay away - «ما يظهرش الا اول مره تشغّل البرنامج». The fact
-- that the phone proved it can post a notification is a fact about the account,
-- not about one install, so it lives here: a reinstall, a new phone or a second
-- device all read the same answer.
--
-- Null means "never proved". The route that sets it is
-- POST /v1/account/phone-alerts/tested, called by the app after the phone
-- accepted a test notification. Nothing else writes it, and no code clears it:
-- if the path breaks later the app shows the control again from the permission
-- it reads off the phone, not by forgetting this stamp.
--
-- Safe to re-run. Apply before deploying the Worker that expects it.

alter table accounts add column if not exists phone_alert_test_ok_at timestamptz;

comment on column accounts.phone_alert_test_ok_at is
  'When the phone last accepted a test notification; null until it ever has.';

do $$
declare
  recorded text;
  expected constant text := '2452ea1b0cabb46f1d00aae7fd4cea72aaf11b9443835db330421bf669f56353';
begin
  select checksum into recorded from schema_migrations where version = '060_phone_alert_test.sql';
  if recorded is not null and recorded <> expected then
    raise exception '060_phone_alert_test.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('060_phone_alert_test.sql', expected);
  end if;
end $$;

commit;
