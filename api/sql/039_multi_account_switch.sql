-- 039: the switch that opens the customer surface, and the read that cannot lie.
--
-- Until this file, the only thing keeping a second account out was a Worker
-- variable: MULTI_ACCOUNT_ENABLED=0 in wrangler.jsonc. Turning the customer
-- version on meant editing a file, committing, and deploying, and the answer to
-- "are customers on right now?" lived in a build artifact rather than in the
-- system that decides it. Turning it off again meant the same round trip.
--
-- The switch is now one row, and one statement moves it:
--
--   update app_settings set value = '1', updated_at = now()
--    where key = 'multi_account_enabled';          -- customers on
--   update app_settings set value = '0', updated_at = now()
--    where key = 'multi_account_enabled';          -- customers off, at once
--
-- It ships '0'. Nothing in this file, and nothing in the Worker, turns it on.
--
-- What the row decides (src/gate.ts is the only reader):
--   * whether an identity that is not the admin may sign in at all;
--   * whether an account that is not the admin may use a session it already
--     holds - so closing the switch locks every customer out on their next
--     request, without touching a single row of their data;
--   * whether the admin may approve a request or issue a code (an activation
--     path while the customer surface is closed would be a way around it).
--
-- Fail-closed: a row that is missing, a table that does not exist yet, or a read
-- that errors all mean CLOSED. The only way to be open is a row that says '1'.
--
-- The environment variable stays, but only as a brake: "0" forces the gate shut
-- whatever the row says, and anything else lets the row decide. It ships "1", so
-- the row is the switch in practice, and setting the variable back to "0" is the
-- emergency stop that needs a deploy - the one action that survives a mistake in
-- the database.
--
-- Nothing secret may ever be stored in this table: its rows are readable by the
-- Worker's role without a policy narrowing them to an account.
--
-- Safe to re-run. Apply before deploying the Worker that reads it; a Worker
-- deployed first sees a missing table, which reads as closed.

create table if not exists app_settings (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now(),
  updated_by uuid references accounts(id) on delete set null
);

insert into app_settings (key, value)
values ('multi_account_enabled', '0')
on conflict (key) do nothing;

alter table app_settings enable row level security;

-- The setting is not per-account, so the policy is "the Worker may read it" and
-- says so out loud. There is no write policy on purpose: a write goes through
-- set_app_setting below, which checks who is asking.
-- Guarded on the role, the way 012 and 030 are: on a cold rollout the role is
-- created in the Neon console and a migration can run before it exists. If that
-- happened, this block is the one thing to run again after the role is there -
-- without it the Worker cannot read the table, which reads as a closed gate.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    drop policy if exists app_settings_read on app_settings;
    create policy app_settings_read on app_settings
      for select to bills_api using (true);
    grant select on app_settings to bills_api;
  end if;
end $$;

-- The read. Security definer because it runs before any account is known (the
-- sign-in path) and must not depend on app.account_id being set.
create or replace function app_setting(p_key text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select value from app_settings where key = p_key
$$;

-- The write. An admin's own transaction may move a setting; anyone else is
-- refused by the database itself, not only by the handler. A transaction with no
-- app.account_id at all - him in the Neon console, a migration, a restore - is
-- the owner working by hand and is allowed, because refusing it would make this
-- file impossible to apply.
create or replace function set_app_setting(p_key text, p_value text, p_actor uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if nullif(current_setting('app.account_id', true), '') is not null and not app_is_admin() then
    raise exception 'not_admin'
      using errcode = 'insufficient_privilege',
            hint = 'app_settings moves through an admin transaction only';
  end if;

  insert into app_settings (key, value, updated_at, updated_by)
  values (p_key, p_value, now(), p_actor)
  on conflict (key) do update
    set value = excluded.value,
        updated_at = now(),
        updated_by = excluded.updated_by;
end
$$;

revoke all on function app_setting(text) from public;
revoke all on function set_app_setting(text, text, uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function app_setting(text) to bills_api;
    grant execute on function set_app_setting(text, text, uuid) to bills_api;
  end if;
end $$;
