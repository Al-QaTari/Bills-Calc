-- 059 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once, after 058. No psql, no
-- meta-commands, no node. It is the same statements as
-- api/sql/059_expiry_alert_fallback.sql, followed by the ledger row, inside one
-- transaction.
--
-- The checksum below is the SHA-256 of api/sql/059_expiry_alert_fallback.sql's bytes
-- (UTF-8, LF, no normalisation).

begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

-- 059: the expiry warning cannot vanish when there is no chat to send it to.
--
-- 058 sends him a Telegram when a customer is about to lapse, and marks the period
-- as reported. If his admin account has no telegram_chat_id the sweep had nothing
-- to send to, and the period stayed unreported: the warning simply did not exist,
-- and nothing said so. This is the fallback, in the same shape as everything else
-- here - a row in the app he already opens, and one log line per sweep.
--
-- The notice goes to every admin account, so it still arrives if the admin row is
-- ever replaced, and it is written for the customer's period exactly once: this
-- function marks `expiry_alerted_on` itself, because writing the row IS the report.
--
-- No DDL, no new column, no change to 058's functions.

create or replace function admin_expiry_notice(
  p_account uuid,
  p_paid_until date,
  p_days_left integer
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  written integer := 0;
  who text;
begin
  select email into who from accounts where id = p_account;
  insert into notifications (account_id, category, title, subtitle)
  select a.id,
         'account',
         'اشتراك عميل قارب على الانتهاء',
         coalesce(who, 'عميل') || ': ينتهي اشتراكه بتاريخ ' ||
         to_char(p_paid_until, 'DD/MM/YYYY') || '، باقي ' || p_days_left ||
         ' يوم. بعد فترة السماح (شهر) يصبح حسابه للقراءة فقط حتى التجديد.'
    from accounts a
   where a.is_admin;
  get diagnostics written = row_count;
  update accounts set expiry_alerted_on = p_paid_until where id = p_account;
  return written;
end
$$;

revoke all on function admin_expiry_notice(uuid, date, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    execute 'grant execute on function admin_expiry_notice(uuid, date, integer) to bills_api';
  end if;
end $$;

do $$
declare
  recorded text;
  expected constant text := '54107b8e8e221d06fce2aa89ace78ea45f31a4320c2e76f659aa7a3ed4103abe';
begin
  select checksum into recorded from schema_migrations where version = '059_expiry_alert_fallback.sql';
  if recorded is not null and recorded <> expected then
    raise exception '059 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('059_expiry_alert_fallback.sql', expected);
  end if;
end $$;

commit;
