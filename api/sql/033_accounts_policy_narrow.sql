-- 033: a customer could make himself the admin, and the database allowed it.
--
-- 004's policy on `accounts` is `id = app_account_id() or app_is_admin()` for ALL
-- commands, with the same expression as the check. An ordinary account must be able
-- to update its own row - the app writes its name, its consent and its notification
-- preferences there - but nothing said which columns. `is_admin` is one of them:
--
--   update accounts set is_admin = true where id = <the customer's own id>;
--
-- and from that moment `app_is_admin()` answers true for him, which is the clause
-- every other policy in 004, 026 and 027 uses to give the admin his view of the
-- deployment. Two statements, no bug in any handler, and the escalation is complete.
--
-- The policy stays as wide as the app needs; the columns that decide who is admin
-- stop being writable from anyone else's transaction. A trigger, not column grants:
-- the Worker's UPDATE on the table is one statement that may carry any column, and
-- splitting it into per-column grants would break the handlers that write several
-- at once (state and session_version together, paid_until and state together).
--
-- The admin's own transactions are unaffected: app_is_admin() is checked first, and
-- it is a security-definer lookup of the caller's own row.

create or replace function accounts_guard_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- No app.account_id at all means the owner is doing the work by hand: a
  -- migration, a restore, or him in the Neon console. Nothing to guard there, and
  -- refusing it would make this file impossible to apply.
  if nullif(current_setting('app.account_id', true), '') is null then
    return new;
  end if;

  -- The admin may change anything about anyone.
  if app_is_admin() then
    return new;
  end if;

  -- The one transition a customer's own transaction is allowed to make: proving a
  -- code. postClaimCode sets app.subscription_claim for that transaction alone, and
  -- only state and paid_until may move - not is_admin, not blocked, not the session
  -- version. Without the flag, nothing moves; with it, only this pair.
  if (new.state is distinct from old.state or new.paid_until is distinct from old.paid_until)
     and current_setting('app.subscription_claim', true) = 'on'
     and new.is_admin is not distinct from old.is_admin
     and new.blocked is not distinct from old.blocked
     and new.session_version is not distinct from old.session_version
     and new.telegram_chat_id is not distinct from old.telegram_chat_id
     and new.renewal_notified_on is not distinct from old.renewal_notified_on then
    return new;
  end if;

  if new.is_admin is distinct from old.is_admin
     or new.state is distinct from old.state
     or new.paid_until is distinct from old.paid_until
     or new.blocked is distinct from old.blocked
     or new.session_version is distinct from old.session_version
     or new.telegram_chat_id is distinct from old.telegram_chat_id
     or new.renewal_notified_on is distinct from old.renewal_notified_on then
    raise exception 'account_privileged_column'
      using errcode = 'insufficient_privilege',
            hint = 'is_admin, state, paid_until, blocked, session_version, telegram_chat_id and renewal_notified_on are the admin''s to change';
  end if;

  return new;
end
$$;

drop trigger if exists accounts_guard_privileged on accounts;
create trigger accounts_guard_privileged
  before update on accounts
  for each row
  execute function accounts_guard_privileged_columns();

revoke all on function accounts_guard_privileged_columns() from public;

-- Safe to re-run. Apply before deploying the Worker that expects it: the trigger
-- refuses writes, so a handler that tried to set one of these for a customer would
-- start failing loudly instead of succeeding quietly.
