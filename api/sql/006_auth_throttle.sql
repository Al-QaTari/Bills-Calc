-- 006: a persistent ceiling on failed sign-in attempts.
--
-- The Worker is stateless and its isolates come and go, so a counter in memory
-- proves nothing. This table is the durable half of the rate limiting: one row
-- per subject (an IP for the Google route, an account for the code route) with
-- the failure count, the last failure and the moment it may try again. The
-- Worker reads it before it does any crypto or touches the database, and the
-- delay grows with each failure.

create table if not exists auth_throttle (
  subject       text primary key,
  failures      integer not null default 0,
  first_failed_at timestamptz not null default now(),
  last_failed_at  timestamptz not null default now(),
  blocked_until timestamptz
);

create index if not exists auth_throttle_blocked_idx on auth_throttle (blocked_until);

-- The API role needs the whole row: it reads, bumps and clears.
grant select, insert, update, delete on auth_throttle to bills_api;
