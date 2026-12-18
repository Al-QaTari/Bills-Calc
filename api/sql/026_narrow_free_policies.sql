-- 026: the admin exemption comes off the two tables no admin route touches.
--
-- 004 gave `notifications` and 017 gave `telegram_link_codes` the same
-- "owner or admin" policy as everything else. The admin panel reads the database
-- as its owner, so it never needed the clause, and src/handlers/admin.ts does not
-- read either table: the exemption was pure exposure. A bug in any admin-scoped
-- handler could read every customer's notifications, or their live Telegram link
-- codes, for no purpose the product has.
--
-- sessions and access_codes keep their exemption in this file on purpose: the
-- suspend and reissue routes really do write another account's rows, and they get
-- narrow security-definer functions of their own rather than a broad policy. The
-- accounts table is last, because the admin reads and writes his own row through
-- the same policy.
--
-- Safe to re-run. Apply before deploying the Worker that expects it.

drop policy if exists notifications_owner on notifications;
create policy notifications_owner on notifications
  for all to bills_api
  using (account_id = app_account_id())
  with check (account_id = app_account_id());

drop policy if exists telegram_link_codes_owner on telegram_link_codes;
create policy telegram_link_codes_owner on telegram_link_codes
  for all to bills_api
  using (account_id = app_account_id())
  with check (account_id = app_account_id());
