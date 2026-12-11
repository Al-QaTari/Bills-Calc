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
