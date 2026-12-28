-- 061: the delete that «مسح الكل» needs.
--
-- `002_ledger_multi_account.sql` granted bills_api select, insert and update on
-- `notifications` and never delete, because nothing deleted a notification then:
-- «مسح» only set read_at. The clear route deletes rows, so in production every
-- call answered `permission denied for table notifications` and the Worker turned
-- that into a 500 - the button did nothing and then said the server had failed.
--
-- The pglite tests could not catch it: they run as the owner of the table, and an
-- owner has every privilege whatever the grants say. The row policy is already
-- `for all` (026), so the grant is the only missing piece.
--
-- Safe to re-run. Apply before deploying a Worker whose clear route deletes.

grant delete on notifications to bills_api;
