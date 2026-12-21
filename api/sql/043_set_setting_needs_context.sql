-- 043: الكتابة في الإعدادات لازم تكون من جلسة حساب معروفة.
--
-- 039's set_app_setting refuses a non-admin, but only when app.account_id is set:
-- `if nullif(current_setting('app.account_id', true), '') is not null and not
-- app_is_admin()`. So a statement from the Worker's own role with NO account
-- context - a path that forgot to open a transaction, a bare statement, a bug in
-- a future handler - moved the customer gate without being anybody. The comment in
-- 039 justified that for the owner working by hand in the console, and that stays
-- true: the owner connects as the table owner, not as bills_api.
--
-- So the rule becomes: bills_api may write only inside an account's transaction,
-- and only an admin's. The owner and a migration (no bills_api role) are unchanged.
-- Row 16.

create or replace function set_app_setting(p_key text, p_value text, p_actor uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  actor text := nullif(current_setting('app.account_id', true), '');
begin
  -- The Worker's role, with nobody's context: refuse instead of writing as nobody.
  -- session_user, not current_user: inside a security definer function current_user
  -- is the owner (this file's author), so it would never be bills_api.
  if session_user = 'bills_api' and actor is null then
    raise exception 'account_context_missing'
      using errcode = 'insufficient_privilege',
            hint = 'app_settings moves through an admin transaction only';
  end if;

  if actor is not null and not app_is_admin() then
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

revoke all on function set_app_setting(text, text, uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function set_app_setting(text, text, uuid) to bills_api;
  end if;
end $$;
