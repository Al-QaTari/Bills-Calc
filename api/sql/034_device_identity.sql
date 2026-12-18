-- 034: a session knows which device it belongs to, not just which browser string.
--
-- Until now a session row carried only `user_agent`, so two phones that both say
-- "Flutter/3.24" were one entry in the device list, and revoking "the device" could
-- only ever mean "that one session row". The app's own devices screen showed two
-- rows that looked identical and could not tell the customer which one to end.
--
-- The app sends `X-Device-Id`: a value it generates once per install and keeps.
-- The Worker stores it on the session row at sign-in, the device list groups by it,
-- and ending a device ends every session that device has - not just the newest.
--
-- Null is allowed and means "this row predates the header": the list falls back to
-- the user-agent string for those, exactly as it does today, so nothing breaks on
-- an app that has not shipped the header yet.

alter table sessions add column if not exists device_id text;

-- The device list reads one account's live sessions and groups them; this is the
-- index that keeps that a lookup rather than a scan.
create index if not exists sessions_account_device_idx
  on sessions (account_id, device_id, last_seen_at desc)
  where revoked_at is null;
