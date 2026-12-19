-- 040: a customer could not link his Telegram chat, and the guard is why.
--
-- The link flow is one-time-code based: the app asks for a code (sql/025 stores
-- only its hash, fifteen minutes, one use), the person presses Start in the bot,
-- and the webhook writes the chat id on the account that asked. That worked for
-- his own account on 14 December and had never been run for a second one.
--
-- It could not have worked. 033 put telegram_chat_id on the guarded list of
-- `accounts` and 038 kept it there, so the webhook's own statement -
-- `update accounts set telegram_chat_id = ... where id = <the customer>` - raised
-- account_privileged_column for every account that is not the admin, and the
-- customer saw a failed link with no explanation. The admin never saw it because
-- app_is_admin() returns early for him, which is exactly why one account working
-- proved nothing about the second.
--
-- The allowance below is that one column, and only inside a transaction that says
-- it is linking (the webhook sets `app.telegram_link = 'on'` for its transaction
-- alone). Every other guarded column must be untouched in the same statement, so
-- this cannot be used to move a state, a date, a session version or is_admin.
--
-- Nothing about the guard's purpose changes: a customer still cannot write his own
-- telegram_chat_id directly, because the flag is only set by the webhook path, and
-- the webhook only runs after a code that belongs to that account is proved.
--
-- create or replace keeps the existing trigger pointing at this function. Apply
-- before deploying the Worker that sets the flag.

create or replace function accounts_guard_privileged_columns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  -- No app.account_id at all means the owner is doing the work by hand: a
  -- migration, a restore, or him in the Neon console.
  if nullif(current_setting('app.account_id', true), '') is null then
    return new;
  end if;

  -- The admin may change anything about anyone.
  if app_is_admin() then
    return new;
  end if;

  -- Sign out everywhere (038): the account bumps its own session version by one
  -- and changes nothing else.
  if new.session_version = old.session_version + 1
     and new.is_admin is not distinct from old.is_admin
     and new.state is not distinct from old.state
     and new.paid_until is not distinct from old.paid_until
     and new.blocked is not distinct from old.blocked
     and new.telegram_chat_id is not distinct from old.telegram_chat_id
     and new.renewal_notified_on is not distinct from old.renewal_notified_on then
    return new;
  end if;

  -- Proving a code (033): only state and paid_until may move, and only when the
  -- claim says so for this transaction.
  if (new.state is distinct from old.state or new.paid_until is distinct from old.paid_until)
     and current_setting('app.subscription_claim', true) = 'on'
     and new.is_admin is not distinct from old.is_admin
     and new.blocked is not distinct from old.blocked
     and new.session_version is not distinct from old.session_version
     and new.telegram_chat_id is not distinct from old.telegram_chat_id
     and new.renewal_notified_on is not distinct from old.renewal_notified_on then
    return new;
  end if;

  -- Linking a Telegram chat: the webhook proved a one-time code that belongs to
  -- this account, and writes the chat id it came from. Nothing else may move.
  if new.telegram_chat_id is distinct from old.telegram_chat_id
     and current_setting('app.telegram_link', true) = 'on'
     and new.is_admin is not distinct from old.is_admin
     and new.state is not distinct from old.state
     and new.paid_until is not distinct from old.paid_until
     and new.blocked is not distinct from old.blocked
     and new.session_version is not distinct from old.session_version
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
            hint = 'is_admin, state, paid_until, blocked, session_version, telegram_chat_id and renewal_notified_on are the admin''s to change; a customer may bump his own session version by one, prove a code, or link a Telegram chat';
  end if;

  return new;
end
$$;

revoke all on function accounts_guard_privileged_columns() from public;
