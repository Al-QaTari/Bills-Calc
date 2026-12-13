-- 008: خ٠١ — when the owner accepted the privacy notice.
--
-- The app shows the notice before the first sign-in and records the acceptance
-- here, so the answer lives with the account and not only on the phone.

alter table accounts add column if not exists consent_at timestamptz;
