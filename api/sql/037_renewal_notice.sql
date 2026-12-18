-- 037: a renewal tells the customer, from the server.
--
-- The expiry warning is written by a job (023), but the renewal itself said
-- nothing: a customer claimed a code, or the admin extended him, and the only place
-- that showed up was the date on his screen. "Did my renewal go through" had no
-- answer in the app that was not the customer reading a date and hoping.
--
-- Two functions, both security definer, because both write a notification for an
-- account that is not necessarily the one the transaction belongs to: the admin
-- renews a customer, and the notifications policy is owner-only (026).
--
-- In-app only. The product rule is that an expiry warning never goes to Telegram,
-- and neither does this: a notification row is read by the app, and nothing here
-- sends anything anywhere.
--
-- Safe to re-run. Apply before deploying the Worker that calls these.

create or replace function notify_subscription_extended(p_account uuid, p_until date)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  if p_account is null or p_until is null then
    return null;
  end if;

  insert into notifications (account_id, category, title, subtitle)
  values (
    p_account,
    'account',
    'تم تجديد الاشتراك',
    'الاشتراك ساري حتى ' || to_char(p_until, 'YYYY-MM-DD') || '.'
  )
  returning id into v_id;

  return v_id;
end
$$;

-- One place that asks the question, so a future writer does not have to know how
-- the table is shaped: is there already a renewal notice for this account with this
-- end date? A retried request must not leave two.
create or replace function notify_subscription_extended_once(p_account uuid, p_until date)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_existing uuid;
begin
  if p_account is null or p_until is null then
    return null;
  end if;

  select id into v_existing
    from notifications
   where account_id = p_account
     and category = 'account'
     and title = 'تم تجديد الاشتراك'
     and subtitle = 'الاشتراك ساري حتى ' || to_char(p_until, 'YYYY-MM-DD') || '.'
   limit 1;

  if v_existing is not null then
    return null;
  end if;

  return notify_subscription_extended(p_account, p_until);
end
$$;

revoke all on function notify_subscription_extended(uuid, date) from public;
revoke all on function notify_subscription_extended_once(uuid, date) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function notify_subscription_extended(uuid, date) to bills_api;
    grant execute on function notify_subscription_extended_once(uuid, date) to bills_api;
  end if;
end $$;
