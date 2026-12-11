-- Step (a): the two tables auth needs. Run once against the Neon database.
-- Everything else (account_id on tbill_purchases, RLS, notifications, audit) comes in 002.

create table if not exists accounts (
  id              uuid primary key default gen_random_uuid(),
  google_sub      text not null unique,
  email           text not null,
  name            text not null,
  state           text not null default 'pendingApproval'
                  check (state in ('pendingApproval','active','expired','suspended','blocked')),
  paid_until      date,
  is_admin        boolean not null default false,
  blocked         boolean not null default false,
  session_version integer not null default 1,
  telegram_chat_id text,
  created_at      timestamptz not null default now(),
  last_login_at   timestamptz
);

create index if not exists accounts_state_idx on accounts (state);

create table if not exists sessions (
  id           uuid primary key,
  account_id   uuid not null references accounts(id) on delete cascade,
  user_agent   text,
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists sessions_account_idx on sessions (account_id, last_seen_at desc);

-- His account is created automatically on his first Google sign-in (ADMIN_GOOGLE_SUB),
-- so no row has to be inserted by hand.

-- The one-day access code: only its hash is stored, so the plain code exists
-- once, in the response that issued it.
create table if not exists access_codes (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references accounts(id) on delete cascade,
  code_hash   text not null,
  issued_at   timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  revoked_at  timestamptz,
  attempts    integer not null default 0
);

create index if not exists access_codes_account_idx on access_codes (account_id, issued_at desc);

-- If an earlier, different version of this table was created without this column,
-- add it rather than fail. Safe to run on either shape.
alter table access_codes add column if not exists revoked_at timestamptz;

-- One row per thing worth telling the customer about: a new login, a yield alert,
-- a maturity. `title` and `subtitle` are written by whoever raises it.
create table if not exists notifications (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references accounts(id) on delete cascade,
  category    text not null check (category in ('security','market','maturity','account')),
  title       text not null,
  subtitle    text not null,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);

create index if not exists notifications_account_idx on notifications (account_id, created_at desc);
