-- 058 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as
-- api/sql/058_expiry_alert_and_block.sql, followed by the ledger row, inside one
-- transaction: if any statement fails, nothing is applied and nothing is recorded.
--
-- The checksum below is the SHA-256 of api/sql/058_expiry_alert_and_block.sql's
-- bytes (UTF-8, LF, no normalisation). If a different checksum is already recorded
-- for this version the block RAISES instead of overwriting it.
--
-- Safe to paste as plain text: no meta-commands, no client-side variables, the only
-- dollar-quoting is the `as $$ ... $$` bodies, and it ends with `commit;`.

begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 058: telling him a customer is about to lapse, and a block that outlives a suspend.
--
-- Two gaps from the multi-customer audit, both about what the admin can see and do:
--
--   1. The expiry warning exists only for the customer. `warn_expiring_subscriptions`
--      (023) writes one in-app notification to the customer's own account and skips
--      his admin account on purpose, and the sweep says so: nothing goes to Telegram.
--      So a customer could lapse without him hearing about it until the portfolio
--      page stopped accepting writes. This adds the other half: a list of the
--      customers inside the window, and a column that records which subscription
--      period was already reported, so he is told once per customer per period -
--      the same dedupe the customer's own warning uses (`renewal_notified_on`).
--      The message itself is sent by the Worker's daily sweep, to his own chat.
--
--   2. `blocked` could only be set at the moment a pending request was rejected
--      (`admin.ts`, postReject). A live customer could be suspended and resumed, but
--      never blocked - the permanent one. The routes are in the Worker; what the
--      database needs is only a way to find his chat without an account context.
--
-- No DDL beyond one nullable column, and no change to any existing function.

alter table accounts add column if not exists expiry_alerted_on date;

-- Who is inside the warning window, and for which period they have not been
-- reported yet. Security definer: the sweep runs with no account context, and the
-- accounts policy is owner-only.
create or replace function expiring_subscriptions(p_today date, p_warn_days integer default 7)
returns table (account_id uuid, email text, paid_until date, days_left integer)
language sql
security definer
set search_path = public
as $$
  select a.id,
         a.email,
         a.paid_until,
         (a.paid_until - p_today)::integer as days_left
    from accounts a
   where a.is_admin = false
     and a.paid_until is not null
     and a.state = 'active'
     and a.paid_until <= p_today + greatest(p_warn_days, 0)
     and coalesce(a.expiry_alerted_on, '0001-01-01'::date) <> a.paid_until
   order by a.paid_until, a.email
$$;

revoke all on function expiring_subscriptions(date, integer) from public;

-- Called after the message actually went out, not before: a failed send leaves the
-- row unreported, so the next sweep tries again instead of losing it.
create or replace function mark_expiry_alerted(p_account uuid, p_paid_until date)
returns void
language sql
security definer
set search_path = public
as $$
  update accounts set expiry_alerted_on = p_paid_until where id = p_account;
$$;

revoke all on function mark_expiry_alerted(uuid, date) from public;

-- His own chat, for the sweep. One admin account exists today; if that ever stops
-- being true this returns the oldest, and the caller sends one message per sweep.
create or replace function admin_telegram_chat()
returns text
language sql
security definer
set search_path = public
as $$
  select nullif(btrim(a.telegram_chat_id), '')
    from accounts a
   where a.is_admin
     and a.telegram_chat_id is not null
     and btrim(a.telegram_chat_id) <> ''
   order by a.created_at
   limit 1
$$;

revoke all on function admin_telegram_chat() from public;

-- The Worker connects as `bills_api`, and `revoke ... from public` above is what
-- keeps everyone else out. Guarded on the role, like 032 and 056: the role is made
-- in the Neon console on a cold rollout.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    execute 'grant execute on function expiring_subscriptions(date, integer) to bills_api';
    execute 'grant execute on function mark_expiry_alerted(uuid, date) to bills_api';
    execute 'grant execute on function admin_telegram_chat() to bills_api';
  end if;
end $$;

do $$
declare
  recorded text;
  expected constant text := '7f484067be5405bf767c296342d68caed4315d725137a227443ae20bf1d245c8';
begin
  select checksum into recorded from schema_migrations where version = '058_expiry_alert_and_block.sql';
  if recorded is not null and recorded <> expected then
    raise exception '058 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('058_expiry_alert_and_block.sql', expected);
  end if;
end $$;

commit;
