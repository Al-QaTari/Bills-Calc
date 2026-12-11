-- Step (c): the one-day access code.
--
-- Only the hash is stored. Issuing a new code revokes the previous one, and a
-- used code stays in the table as the audit trail of when the account opened.

create table if not exists access_codes (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references accounts(id) on delete cascade,
  code_hash   text not null,
  issued_at   timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  attempts    integer not null default 0
);

create index if not exists access_codes_account_idx
  on access_codes (account_id, issued_at desc);
