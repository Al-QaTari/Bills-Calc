-- Step (b): what the snapshot endpoint needs on top of 001.
--
-- Two additive changes only. Nothing here touches a row the Python app writes,
-- and both statements are safe to run twice.
--
-- Deliberately NOT in this migration:
--   * tbill_purchases.account_id and row-level security. The API runs with the
--     single-account guard on (MULTI_ACCOUNT_ENABLED=0), so there is exactly one
--     account, and the Streamlit ledger keeps writing rows without that column.
--     It lands together with the multi-account flip, when the Python side starts
--     filtering by account_id; adding it earlier would only add a NULL column
--     nobody reads.

-- Optimistic concurrency for the API's own edits: the client sends the version
-- it last saw and a mismatch is a 409 instead of a silent overwrite.
alter table tbill_purchases
  add column if not exists version integer not null default 1;

-- The notification centre: login events, yield alerts, maturity alerts.
create table if not exists notifications (
  id          uuid primary key default gen_random_uuid(),
  account_id  uuid not null references accounts(id) on delete cascade,
  category    text not null check (category in ('security','market','maturity','account')),
  title       text not null,
  subtitle    text not null default '',
  link_label  text,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);

create index if not exists notifications_account_idx
  on notifications (account_id, created_at desc);
