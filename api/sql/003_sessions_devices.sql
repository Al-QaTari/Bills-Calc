-- 003: a session can be voided, so the device list stops counting dead sign-ins.
--
-- RUN THIS BEFORE DEPLOYING THE WORKER THAT READS IT. The snapshot's session
-- query selects `revoked_at`; on a database without this column every snapshot
-- fails with 42703. Check afterwards with GET /v1/admin/db: it reports
-- "sessionsRevokedAt": true once the column exists.
--
-- Safe to run more than once.

alter table sessions add column if not exists revoked_at timestamptz;

-- The device list reads one account's sessions newest first, and only the ones
-- that are still valid matter.
create index if not exists sessions_account_live_idx
  on sessions (account_id, created_at desc)
  where revoked_at is null;

-- What "valid" means from here on, for anyone reading the table by hand:
--   revoked_at is null            -- not ended by a logout-everywhere or a suspend
--   and created_at > now() - interval '7 days'   -- younger than the session lifetime
--
-- Rows are never deleted when a session ends; they are marked, and the next
-- sign-in prunes the dead ones (past 7 days, or revoked more than a day ago),
-- bounded to 500 rows for that account. No cron job.

-- The role from 002 already has the grants this needs; re-stated so the file can
-- be run on a database where 002's grants were applied by hand:
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert, update, delete on sessions to bills_api;
  end if;
end $$;
