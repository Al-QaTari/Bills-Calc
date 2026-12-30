-- 065: a notification carries the day of the event, not the day it was written.
--
-- `notifications.created_at` defaulted to now(), and `_check_and_send_telegram_alerts_blocking`
-- writes the centre's row on every run for every alert `check_yield_changes` still
-- returns - an alert stays live until a newer session is posted for its tenor. So a
-- row created for a 24 December auction on 30 December reads 30/12/2026 in the app:
-- four rows did exactly that on 30 December, carrying the 24 and 27 December yields.
--
-- This adds the writer that takes the date. The five-argument function stays as it
-- is, so 052's callers and 055's grants keep working, and the six-argument call is
-- the one the fan-out makes. A null date still means now(), so an older caller that
-- has nothing to say about the event cannot write a row with no time at all.

create or replace function write_notification(
  p_account uuid,
  p_category text,
  p_title text,
  p_subtitle text,
  p_key text,
  p_created_at timestamptz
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
  if p_category not in ('security', 'market', 'maturity', 'account') then
    raise exception 'unknown notification category: %', p_category
      using errcode = '22023';
  end if;
  insert into notifications (account_id, category, title, subtitle, dedupe_key, created_at)
  values (
    p_account,
    p_category,
    left(coalesce(p_title, ''), 200),
    left(coalesce(p_subtitle, ''), 500),
    nullif(p_key, ''),
    coalesce(p_created_at, now())
  )
  on conflict (account_id, dedupe_key) where dedupe_key is not null do nothing
  returning id into v_id;
  return v_id;
end
$$;

-- The same grant shape 055 gave the five-argument function: security definer, so
-- nobody gets execute through PUBLIC, and the two roles that call it get it by name.
revoke all on function write_notification(uuid, text, text, text, text, timestamptz) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    grant execute on function write_notification(uuid, text, text, text, text, timestamptz) to bills_py;
  end if;
end $$;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function write_notification(uuid, text, text, text, text, timestamptz) to bills_api;
  end if;
end $$;
