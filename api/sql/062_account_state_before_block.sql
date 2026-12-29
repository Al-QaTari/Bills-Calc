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
