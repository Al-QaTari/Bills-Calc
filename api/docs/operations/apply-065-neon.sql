-- 065 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. It is the same
-- statements as api/sql/065_notification_event_date.sql, followed by the ledger row, inside one transaction.
--
-- The checksum below is the SHA-256 of api/sql/065_notification_event_date.sql's bytes (UTF-8, LF, no
-- normalisation).
--
-- Adds the writer that takes the event date. The five-argument function is untouched, so 052 and 055 keep working.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

do $$
declare
  recorded text;
  expected constant text := '63aa3238821ae3febe8b395790ad151b205eff3b5ec77e43b0d8a16837822baa';
begin
  select checksum into recorded from schema_migrations where version = '065_notification_event_date.sql';
  if recorded is not null and recorded <> expected then
    raise exception '065_notification_event_date.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('065_notification_event_date.sql', expected);
  end if;
end $$;

commit;
