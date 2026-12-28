-- 052 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/052_notification_writers.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 052 adds `dedupe_key` to notifications, the unique index on it, and
-- `write_notification()`. This is the one whose absence breaks writes rather than
-- reads: the Worker already deployed names `dedupe_key` in its notification insert
-- (the sign-in and Telegram-link paths) and calls `write_notification` on the admin
-- remind route, so both fail until this runs. The index build locks `notifications`
-- against writes for a moment; the table is small.
--
-- The checksum below is the SHA-256 of api/sql/052_notification_writers.sql's bytes (UTF-8, LF, no
-- normalisation). If a different checksum is already recorded for this version the
-- block RAISES instead of overwriting it, and the runner will refuse it too.
--
-- Safe to paste as plain text: no meta-commands, no client-side variables, the only
-- dollar-quoting is the `do $$ ... $$` blocks, and it ends with `commit;`.

begin;

-- The ledger table, if this database has never been recorded before (the runner
-- creates it, api/src/migrations.ts:81). Same definition, so a later run of the
-- runner finds the table it expects instead of a second one.
create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 052 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'ca57025b683776c1d114ba1bb2b055d2c4403bbb073e151a5da7f35087f65725';
begin
  select checksum into recorded from schema_migrations where version = '052_notification_writers.sql';
  if recorded is not null and recorded <> expected then
    raise exception '052 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('052_notification_writers.sql', expected);
  end if;
end $$;

commit;
