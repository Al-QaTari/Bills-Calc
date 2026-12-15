-- 022: per-account notification preferences.
--
-- The app's notification screen needs to know which alerts reach the customer, and
-- the senders need to honour the answer. Two kinds are switchable, because those
-- are the two the product promises (shared yield alerts, and maturity alerts about
-- the customer's own bills). Security and account messages - a new sign-in, a
-- renewal reminder, a suspension - are not switchable: they are how the person
-- knows something happened to their account, and a customer turning them off
-- would be turning off the record of their own money.
--
-- Two columns on accounts rather than a new table: one row per account already
-- exists, it is already protected by the accounts policy (004), and a missing row
-- can never mean "no preferences". Defaults are true, so an account that never
-- touches the screen keeps receiving what it receives today.
--
-- Safe to re-run. Apply before deploying the Worker that reads them.

alter table accounts
  add column if not exists notify_market boolean not null default true,
  add column if not exists notify_maturity boolean not null default true;
