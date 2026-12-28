-- «جرّب الآن» is a first-run confirmation, not a permanent button.
--
-- His words, 28 December: the test notification arrived, and the button should
-- then go away and stay away - «ما يظهرش الا اول مره تشغّل البرنامج». The fact
-- that the phone proved it can post a notification is a fact about the account,
-- not about one install, so it lives here: a reinstall, a new phone or a second
-- device all read the same answer.
--
-- Null means "never proved". The route that sets it is
-- POST /v1/account/phone-alerts/tested, called by the app after the phone
-- accepted a test notification. Nothing else writes it, and no code clears it:
-- if the path breaks later the app shows the control again from the permission
-- it reads off the phone, not by forgetting this stamp.
--
-- Safe to re-run. Apply before deploying the Worker that expects it.

alter table accounts add column if not exists phone_alert_test_ok_at timestamptz;

comment on column accounts.phone_alert_test_ok_at is
  'When the phone last accepted a test notification; null until it ever has.';
