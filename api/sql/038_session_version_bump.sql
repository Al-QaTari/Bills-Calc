-- 038: a customer may sign out everywhere, and 033 would not let him.
--
-- The number is 038 because 038 was freed: the site-table grants that used to live
-- in 038_python_site_tables_grants.sql moved into the owner script that creates
-- those tables (scripts/sql/python_side_tables.sql), so the file was deleted rather
-- than left as a migration that could only skip. The sequence has no hole, and a
-- database that applied the old 038 keeps its ledger row under that file name and is
-- unaffected by this one.
--
-- 033's trigger guards the privileged columns of `accounts` against the customer's
-- own transactions: is_admin, state, paid_until, blocked, session_version,
-- telegram_chat_id and renewal_notified_on. It was written to stop a customer
-- promoting himself or re-dating his own subscription, and for six of those seven
-- columns that is exactly right.
--
-- `session_version` is the exception it missed. Bumping it is what "sign out
-- everywhere" does (POST /v1/auth/logout with {"allDevices": true}): it voids every
-- token the customer holds, which is a de-escalation, not a privilege change. Under
-- 033 the request raised `account_privileged_column` and the route answered 500 for
-- every customer who is not the admin. The admin never saw it, because app_is_admin()
-- returns early for him - which is also why the test that covers the route seeded an
-- admin account and stayed green.
--
-- The allowance is narrow on purpose: exactly +1, and every other guarded column
-- must be untouched in the same statement. A jump of two, a decrease, or a bump
-- riding along with a change to state or paid_until is still refused.
--
-- create or replace keeps the existing trigger pointing at this function, so nothing
-- has to be re-created here. Apply before deploying the Worker that relies on it.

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

  -- Sign out everywhere: the account bumps its own session version by one and
  -- changes nothing else. This voids every token the customer holds, so it cannot
  -- be used to gain anything.
  if new.session_version = old.session_version + 1
     and new.is_admin is not distinct from old.is_admin
     and new.state is not distinct from old.state
     and new.paid_until is not distinct from old.paid_until
     and new.blocked is not distinct from old.blocked
     and new.telegram_chat_id is not distinct from old.telegram_chat_id
     and new.renewal_notified_on is not distinct from old.renewal_notified_on then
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
            hint = 'is_admin, state, paid_until, blocked, session_version, telegram_chat_id and renewal_notified_on are the admin''s to change; a customer may only bump his own session version by one';
  end if;

  return new;
end
$$;

revoke all on function accounts_guard_privileged_columns() from public;
