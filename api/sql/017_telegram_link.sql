-- 017: linking a Telegram chat to an account, without a developer in the loop.
--
-- The app asks for a one-time code, opens t.me/<bot>?start=<code>, the person
-- presses Start, and the bot's webhook records that chat on the account. Nobody
-- copies a chat id by hand.
--
-- Safe to re-run. Apply after 004 (the accounts policy).

create table if not exists telegram_link_codes (
  code        text primary key,
  account_id  uuid not null references accounts(id) on delete cascade,
  created_at  timestamptz not null default now(),
  used_at     timestamptz
);

create index if not exists telegram_link_codes_account_idx
  on telegram_link_codes (account_id, created_at desc);

-- One code per account is enough: issuing a new one retires the previous.
alter table telegram_link_codes enable row level security;

drop policy if exists telegram_link_codes_owner on telegram_link_codes;
create policy telegram_link_codes_owner on telegram_link_codes
  for all to bills_api
  using (account_id = app_account_id() or app_is_admin())
  with check (account_id = app_account_id() or app_is_admin());

grant select, insert, update, delete on telegram_link_codes to bills_api;

-- The webhook has no session, so it cannot set app.account_id before it knows
-- whose code it is looking at. This is the smallest opening that answers that
-- one question, the same shape as 016.
create or replace function app_account_id_by_telegram_code(link_code text)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select account_id from telegram_link_codes
   where code = link_code and used_at is null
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
