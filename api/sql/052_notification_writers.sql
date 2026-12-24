-- 052: one row per event, from either writer, and a way for Python to write it.
--
-- Item 7 of his list: the notification centre had two writers (023's expiry
-- warning and 037's renewal notice) and nothing else. Market and maturity alerts
-- only ever went to Telegram, and a sign-in left no trace at all. Adding the
-- writers needs two things this file provides:
--
--   1. `dedupe_key` on notifications, unique per account. The Python fan-out runs
--      on a schedule and can be re-run by hand, and the Worker can retry a
--      request; without a key on the row, every retry writes a second copy of the
--      same event. The value is the same key the Telegram side already uses in
--      `sent_alerts`, so one event is one row and one message.
--   2. `write_notification()`, a security-definer writer for the Python role.
--      `notifications` has RLS on and its policy is owner-only (026), and the
--      fan-out writes a row for each recipient while connected as one role - so a
--      policy cannot express it and a direct insert would silently match nothing.
--      Same reason `alert_recipients()` exists in 041.
--
-- Safe to re-run. Apply before deploying the Worker and the Python side that use
-- it: the Worker's insert names `dedupe_key`, and a Worker ahead of this migration
-- fails the sign-in write.

alter table notifications add column if not exists dedupe_key text;

-- One row per (account, event). A partial index, because the two writers that came
-- before this file have no key and their rows must not collide with each other.
create unique index if not exists notifications_dedupe_idx
  on notifications (account_id, dedupe_key)
  where dedupe_key is not null;

-- The writer. Returns the new row's id, or null when the event was already
-- recorded for that account - a caller can log "already there" without treating
-- it as a failure.
create or replace function write_notification(
  p_account uuid,
  p_category text,
  p_title text,
  p_subtitle text,
  p_key text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id uuid;
begin
  if p_account is null then
    return null;
  end if;
  -- The table's own check constraint lists the categories; this refuses an unknown
  -- one with a clear message instead of a constraint violation from inside a
  -- security-definer function.
  if p_category not in ('security', 'market', 'maturity', 'account') then
    raise exception 'unknown notification category: %', p_category
      using errcode = '22023';
  end if;
  insert into notifications (account_id, category, title, subtitle, dedupe_key)
  values (
    p_account,
    p_category,
    left(coalesce(p_title, ''), 200),
    left(coalesce(p_subtitle, ''), 500),
    nullif(p_key, '')
  )
  on conflict (account_id, dedupe_key) where dedupe_key is not null do nothing
  returning id into v_id;
  return v_id;
end
$$;

-- The Python fan-out writes these rows, so its role needs the function and nothing
-- else: no grant on the table, no policy for it.
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    grant execute on function write_notification(uuid, text, text, text, text) to bills_py;
  end if;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function write_notification(uuid, text, text, text, text) to bills_api;
  end if;
end $$;

-- Check it before trusting it:
--   select write_notification('<account id>', 'market', 'عنوان', 'تفصيل', 'test|1');
--   select write_notification('<account id>', 'market', 'عنوان', 'تفصيل', 'test|1');
-- The second call answers null, and the account has one row with that key.
