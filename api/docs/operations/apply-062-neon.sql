-- 062 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once, after 061. No psql, no
-- meta-commands, no node. It is the same statements as
-- api/sql/062_account_state_before_block.sql, followed by the ledger row, inside one
-- transaction.
--
-- The checksum below is the SHA-256 of api/sql/062_account_state_before_block.sql's
-- bytes (UTF-8, LF, no normalisation).
--
-- Apply it before the Worker that writes it: `postBlock` and `postReject` write
-- state_before_block, and `postUnblock` restores from it.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 062: a block remembers what it interrupted.
--
-- `postBlock` overwrote `state` with 'blocked' and threw away what the account was
-- before, and `postReject` did the same to a pending request. Unblocking then had
-- nothing to restore, so it guessed from `paid_until`: a rejected signup (no date)
-- came back 'active', a suspended customer came back 'active' instead of suspended,
-- and a customer inside the grace month was written as 'expired' - which
-- `effectiveState` reads as read-only, so the rest of the grace month vanished.
--
-- This column is the state the block interrupted. It is null on a row that was never
-- blocked, and on rows blocked before this migration, where the unblock route falls
-- back to the date and to 'pendingApproval' for a row with no date at all.
--
-- Safe to re-run. Apply before deploying the Worker that writes it.

alter table accounts add column if not exists state_before_block text;

comment on column accounts.state_before_block is
  'The state the account had before it was blocked; null when it was never blocked or was blocked before 062.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'accounts_state_before_block_check') then
    alter table accounts add constraint accounts_state_before_block_check
      check (state_before_block is null
             or state_before_block in ('pendingApproval', 'active', 'readOnly', 'expired', 'suspended'));
  end if;
end $$;

do $$
declare
  recorded text;
  expected constant text := 'a03bd9d1b6fcfba70188f59ecfee8e2d1588e955bf6617d8363f308dac28ea41';
begin
  select checksum into recorded from schema_migrations where version = '062_account_state_before_block.sql';
  if recorded is not null and recorded <> expected then
    raise exception '062_account_state_before_block.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('062_account_state_before_block.sql', expected);
  end if;
end $$;

commit;
