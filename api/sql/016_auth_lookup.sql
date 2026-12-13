-- 016: the one lookup that cannot run inside an account-scoped transaction.
--
-- Sign-in starts from a Google subject, before the Worker knows which account it
-- belongs to. There is no account id to put in app.account_id, so the accounts
-- policy (004) hides every row and the subject lookup would always find nothing.
--
-- This function is the smallest opening that fixes it: it returns the id of the
-- row carrying that subject and nothing else, so the Worker still reads the row
-- itself under the account's own scope. It runs as the owner (security definer)
-- with a pinned search_path, and only the application role may execute it.
--
-- Safe to re-run. Apply after 004.

create or replace function app_account_id_by_google_sub(subject text)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select id from accounts where google_sub = subject limit 1
$$;

revoke all on function app_account_id_by_google_sub(text) from public;

-- The role may not exist yet on a fresh database; grant when it does, the same
-- way 005 and 011 do.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function app_account_id_by_google_sub(text) to bills_api;
  end if;
end $$;
