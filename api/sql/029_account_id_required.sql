-- 029: every bill belongs to an account, and the database says so.
--
-- 002 added `account_id` and, because the Python side still inserted bills without
-- one, a trigger that filled it in with the admin account. That was a bridge, and
-- bridges that stay become the design: a bill inserted without an owner silently
-- became his, so one forgotten `account_id` in any future writer would put a
-- customer's bill in the operator's wallet. The Python ledger writes the column
-- itself now (patch 2, `LedgerStore.add`), so the bridge can go and the column can
-- become what it always meant.
--
-- Order matters, and this file does it in one pass:
--   1. backfill - any row still without an owner goes to the admin account, which
--      is where the trigger would have put it anyway, so no bill changes hands;
--   2. drop the trigger and its function;
--   3. make the column NOT NULL.
--
-- If there is no admin account the backfill changes nothing and step 3 fails
-- loudly: that is the correct outcome, because a database with bills and no admin
-- account is not one to guess about.
--
-- Check before running:
--   select count(*) from tbill_purchases where account_id is null;   -- expected 0 after
--   select count(*) from accounts where is_admin;                    -- expected 1
--
-- Wrapped in one transaction on purpose: if there is no admin account the last
-- statement fails and *nothing* applies, instead of leaving the trigger dropped and
-- the column still nullable. Safe to re-run.

begin;

update tbill_purchases
   set account_id = (select id from accounts where is_admin order by created_at limit 1)
 where account_id is null;

drop trigger if exists tbill_default_account on tbill_purchases;
drop function if exists tbill_default_account();

alter table tbill_purchases alter column account_id set not null;

commit;
