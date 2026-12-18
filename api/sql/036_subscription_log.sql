-- 036: every change to a subscription's end date leaves a row behind.
--
-- `paid_until` was only ever a value: the claim extended it, the admin route set it,
-- and once it changed there was no record of what it had been. "Why does this
-- customer have 90 more days" had no answer that did not depend on trusting whoever
-- remembered issuing a code.
--
-- A trigger rather than a call in each handler, for the same reason 033 is a trigger:
-- there are several writers today (a code claim in postClaimCode, the admin's
-- PATCH subscription, the lapse sweep) and any future one would have to remember to
-- log. The trigger cannot be forgotten, and it records the old value and the new one
-- on the same row, which is what makes the extension auditable.
--
-- Who did it: `app.account_id` is the account whose transaction this is, so for an
-- admin action it is the admin and for a claim it is the customer himself. That is
-- enough to tell the two apart, and the reason column says which path it was when
-- the handler sets `app.subscription_reason`; otherwise it stays 'unspecified'
-- rather than guessing.

create table if not exists subscription_log (
  id             bigserial primary key,
  account_id     uuid not null references accounts(id) on delete cascade,
  actor_id       uuid,
  reason         text not null default 'unspecified',
  old_paid_until date,
  new_paid_until date,
  grant_days     integer,
  created_at     timestamptz not null default now()
);

create index if not exists subscription_log_account_idx
  on subscription_log (account_id, created_at desc);

alter table subscription_log enable row level security;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert on subscription_log to bills_api;
    grant usage, select on sequence subscription_log_id_seq to bills_api;

    drop policy if exists subscription_log_read on subscription_log;
    create policy subscription_log_read on subscription_log
      for select to bills_api
      using (account_id = nullif(current_setting('app.account_id', true), '')::uuid or app_is_admin());
  end if;
end $$;

create or replace function log_subscription_change()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid;
  v_reason text;
begin
  if new.paid_until is not distinct from old.paid_until then
    return new;
  end if;

  v_actor := nullif(current_setting('app.account_id', true), '')::uuid;
  v_reason := coalesce(nullif(current_setting('app.subscription_reason', true), ''), 'unspecified');

  insert into subscription_log (account_id, actor_id, reason, old_paid_until, new_paid_until, grant_days)
  values (
    new.id,
    v_actor,
    v_reason,
    old.paid_until,
    new.paid_until,
    case when new.paid_until is null or old.paid_until is null then null
         else (new.paid_until - old.paid_until) end
  );

  return new;
end
$$;

drop trigger if exists accounts_log_subscription on accounts;
create trigger accounts_log_subscription
  after update on accounts
  for each row
  execute function log_subscription_change();

revoke all on function log_subscription_change() from public;

-- Safe to re-run. Apply before deploying the Worker that expects it: the trigger is
-- what writes the log, and a database without it simply has no rows to show.
