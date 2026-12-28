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
