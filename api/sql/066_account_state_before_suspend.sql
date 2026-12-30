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
