-- 019: a per-account ceiling on the API itself, not only on sign-in.
--
-- 006 covers the two routes an attacker guesses on (sign-in and the access
-- code). Everything else was open: a signed-in client - a buggy retry loop, a
-- script, a stolen token - could call the snapshot as fast as the network
-- allowed, and every call is a Neon query on a free plan.
--
-- One row per account: the start of the current fixed window and how many
-- requests it has used. The Worker bumps it in one statement on every
-- authenticated request (src/api-throttle.ts), and the daily cron deletes rows
-- whose window is a day old, so the table stays as small as the account list.
--
-- No row-level security here, for the same reason auth_throttle has none: the
-- row is a counter keyed by an account id, it holds no customer data, and the
-- limiter has to run before the account's own scope is opened. The grant is what
-- restricts it to the API role.
--
-- Safe to re-run. Apply before deploying the Worker that writes to it.

create table if not exists api_throttle (
  subject           text primary key,
  window_started_at timestamptz not null default now(),
  used              integer not null default 0
);

create index if not exists api_throttle_window_idx on api_throttle (window_started_at);

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert, update, delete on api_throttle to bills_api;
  end if;
end $$;
