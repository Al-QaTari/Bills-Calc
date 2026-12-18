-- 025: the Telegram link code is stored as a hash, and the webhook secret may
-- arrive in Telegram's own header instead of the URL.
--
-- Two changes, one file, because they touch the same route.
--
-- 1. The code was kept in clear text. It is a bearer token: whoever reads the
--    table inside the fifteen minutes it lives can link their own Telegram chat
--    to that account and start receiving the customer's alerts. It is now stored
--    as HMAC-SHA256 under SECRET_CODE, the same secret the access codes use, and
--    the lookup below matches the hash. The Worker hashes what the person typed
--    before it knows whose code it is, so the key carries no account salt.
--
--    Codes issued before this file cannot be looked up any more - they were
--    plain text and no hash exists for them - so they are retired rather than
--    left in the table as working tokens. Anyone mid-link when this is applied
--    asks for a new code; the app does that with one tap.
--
-- 2. `setWebhook` takes a `secret_token`, and Telegram then sends it back on
--    every update as `X-Telegram-Bot-Api-Secret-Token`. The Worker checks that
--    header first and keeps the path check as the fallback, so the webhook he
--    has registered today keeps working through the deploy. Re-registering with
--    a secret_token is what moves the secret out of the URL and out of logs.
--
-- Safe to re-run. Apply before deploying the Worker that writes the hash.

alter table telegram_link_codes drop constraint if exists telegram_link_codes_pkey;
alter table telegram_link_codes alter column code drop not null;
alter table telegram_link_codes add column if not exists code_hash text;

create unique index if not exists telegram_link_codes_hash_idx
  on telegram_link_codes (code_hash) where code_hash is not null;

-- Plain-text codes have no hash and can never be found again: retire them so no
-- working token is left behind.
update telegram_link_codes set used_at = now()
 where used_at is null and code_hash is null;

-- The parameter name is part of the identity check on `create or replace`, so the
-- old signature goes first, exactly as 023 does for its own sweep.
drop function if exists app_account_id_by_telegram_code(text);

create function app_account_id_by_telegram_code(link_code_hash text)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select account_id from telegram_link_codes
   where code_hash = link_code_hash and used_at is null
     and created_at > now() - interval '15 minutes'
   limit 1
$$;

revoke all on function app_account_id_by_telegram_code(text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function app_account_id_by_telegram_code(text) to bills_api;
  end if;
end $$;
