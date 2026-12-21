-- 023: a lapsed subscription becomes READ-ONLY, and the customer is warned in the app.
--
-- 018 turned a passed paid_until into 'expired', and the guard refused every data
-- route: a full lock. His decision (15 Dec) is different: the customer keeps
-- seeing their own data and loses only the ability to change it, and the warning
-- arrives inside the app, never through the bot.
--
-- So three changes here:
--   1. a new state, 'readOnly', for an account that may read but not write. The
--      old 'expired' rows are moved onto it, and 'expired' stays in the allowed
--      list only so a database that has not run this file keeps working.
--   2. the grace month: an account keeps FULL access for a number of days after
--      paid_until (passed in by the Worker, GRACE_DAYS = 30), and only then
--      becomes read-only.
--   3. the in-app warning: one notification row per subscription period, written
--      when paid_until is inside the warning window, so the customer sees it in
--      the app's notifications list. Nothing is sent to Telegram.
--
-- renewal_notified_on is the period the warning was written for: it holds the
-- paid_until value it warned about, so a renewal (a new paid_until) warns again
-- and a sweep that runs twice in a day does not duplicate the row.
--
-- Safe to re-run. Apply before deploying the Worker that calls these.

alter table accounts add column if not exists renewal_notified_on date;

do $$ begin
  alter table accounts drop constraint if exists accounts_state_check;
  alter table accounts add constraint accounts_state_check
    check (state in ('pendingApproval', 'active', 'readOnly', 'expired', 'suspended', 'blocked'));
end $$;

update accounts set state = 'readOnly' where state = 'expired';

-- The old one-argument sweep is replaced, not overloaded: a second signature
-- would leave the cron calling whichever matched first.
drop function if exists expire_lapsed_subscriptions(date);

create or replace function expire_lapsed_subscriptions(p_today date, p_grace_days integer default 30)
returns integer
language sql
security definer
set search_path = public
as $$
  with lapsed as (
    update accounts
       set state = 'readOnly'
     where state = 'active'
       -- His own account is never lapsed by date.
       and is_admin = false
       and paid_until is not null
       -- The grace month: full access until paid_until + grace, read-only after it.
       and paid_until + greatest(p_grace_days, 0) < p_today
    returning id
  )
  select count(*)::int from lapsed
$$;

revoke all on function expire_lapsed_subscriptions(date, integer) from public;

-- The warning, inside the app. One row per subscription period, and only for the
-- customer's own account: his admin account is never warned about a subscription.
create or replace function warn_expiring_subscriptions(p_today date, p_warn_days integer default 7)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  written integer;
begin
  with ins as (
    insert into notifications (account_id, category, title, subtitle)
    select a.id,
           'account',
           'اشتراكك قارب على الانتهاء',
           'ينتهي اشتراكك بتاريخ ' || to_char(a.paid_until, 'DD/MM/YYYY') ||
           '. بعد انتهاء فترة السماح يصبح التطبيق للقراءة فقط حتى التجديد.'
      from accounts a
     where a.is_admin = false
       and a.paid_until is not null
       -- 029: كان بيكتب «قارب على الانتهاء» لأي حساب paid_until قريب، حتى حساب
       -- قاعد على القراءة-فقط من شهور. التحذير ده للحساب النشط اللي اشتراكه
       -- لسه شغال.
       and a.state = 'active'
       and a.paid_until <= p_today + greatest(p_warn_days, 0)
       and coalesce(a.renewal_notified_on, '0001-01-01'::date) <> a.paid_until
    returning account_id
  ), upd as (
    update accounts a
       set renewal_notified_on = a.paid_until
      from ins
     where a.id = ins.account_id
    returning a.id
  )
  select count(*)::int into written from ins;
  return written;
end
$$;

revoke all on function warn_expiring_subscriptions(date, integer) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function expire_lapsed_subscriptions(date, integer) to bills_api;
    grant execute on function warn_expiring_subscriptions(date, integer) to bills_api;
  end if;
end $$;
