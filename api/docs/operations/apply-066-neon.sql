-- 066 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. It is the same
-- statements as api/sql/066_account_state_before_suspend.sql, followed by the ledger row, inside one transaction.
--
-- The checksum below is the SHA-256 of api/sql/066_account_state_before_suspend.sql's bytes (UTF-8, LF, no
-- normalisation).
--
-- Apply it before the Worker that writes it: `postSuspend` writes state_before_suspend and `postResume` restores from it.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 066: a suspension remembers what it interrupted, the way a block does.
--
-- `postSuspend` overwrote `state` with 'suspended' and kept nothing, so `postResume`
-- guessed from `paid_until`: a customer inside the grace month came back 'expired',
-- which `effectiveState` reads as read-only, and the rest of the grace month
-- vanished; a row with no date at all came back 'expired' too instead of
-- 'pendingApproval'. 062 fixed exactly this for a block; this is the same column for
-- a suspension.
--
-- Null on a row that was never suspended, and on rows suspended before this
-- migration, where resume falls back to the date rule and to 'pendingApproval' for a
-- row with no date.
--
-- Safe to re-run. Apply before deploying the Worker that writes it.

alter table accounts add column if not exists state_before_suspend text;

comment on column accounts.state_before_suspend is
  'The state the account had before it was suspended; null when it was never suspended or was suspended before 066.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'accounts_state_before_suspend_check') then
    alter table accounts add constraint accounts_state_before_suspend_check
      check (state_before_suspend is null
             or state_before_suspend in ('pendingApproval', 'active', 'readOnly', 'expired', 'suspended'));
  end if;
end $$;

do $$
declare
  recorded text;
  expected constant text := 'b5e1f8972a5162e06ce45117f47a2f6f6594bccdafb5cd53c666bdcba6a8fdec';
begin
  select checksum into recorded from schema_migrations where version = '066_account_state_before_suspend.sql';
  if recorded is not null and recorded <> expected then
    raise exception '066_account_state_before_suspend.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('066_account_state_before_suspend.sql', expected);
  end if;
end $$;

commit;
