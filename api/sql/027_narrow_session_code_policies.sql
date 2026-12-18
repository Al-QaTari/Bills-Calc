-- 027: the admin exemption comes off sessions and access_codes.
--
-- These two are different from the pair in 026: the suspend route really does void
-- another account's sessions, and the reissue route really does retire and insert
-- another account's code. So the clause cannot simply be dropped - it is replaced
-- by one narrow function per route, the same shape 018 and 021 already use for the
-- scheduled work. Each function does exactly what its route did, takes the target
-- account as an argument, and returns nothing but what the route needs.
--
-- The Worker's own reads and writes of its own rows are unaffected: with
-- app.account_id set, the owner policy still matches.
--
-- Safe to re-run. Apply before deploying the Worker that calls these.

drop policy if exists sessions_owner on sessions;
create policy sessions_owner on sessions
  for all to bills_api
  using (account_id = app_account_id())
  with check (account_id = app_account_id());

drop policy if exists access_codes_owner on access_codes;
create policy access_codes_owner on access_codes
  for all to bills_api
  using (account_id = app_account_id())
  with check (account_id = app_account_id());

-- POST /v1/admin/accounts/{id}/suspend: every live session of that account ends.
-- Returns how many rows it voided, so the route can log it and a silent no-op is
-- visible instead of being mistaken for success.
create or replace function revoke_account_sessions(p_account uuid)
returns integer
language sql
security definer
set search_path = public, pg_temp
as $$
  with ended as (
    update sessions set revoked_at = now()
     where account_id = p_account and revoked_at is null
    returning id
  )
  select count(*)::int from ended
$$;

-- POST /v1/admin/accounts/{id}/code: the account's live code dies and the new hash
-- takes its place. One function, so there is never a moment with two live codes.
create or replace function issue_code_for(p_account uuid, p_hash text, p_ttl_hours integer)
returns table (id text, expires_at text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update access_codes set revoked_at = now()
   where account_id = p_account and used_at is null and revoked_at is null;

  return query
    insert into access_codes (account_id, code_hash, expires_at)
    values (p_account, p_hash, now() + (greatest(p_ttl_hours, 1) || ' hours')::interval)
    returning access_codes.id::text,
              to_char(access_codes.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
end
$$;

revoke all on function revoke_account_sessions(uuid) from public;
revoke all on function issue_code_for(uuid, text, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function revoke_account_sessions(uuid) to bills_api;
    grant execute on function issue_code_for(uuid, text, integer) to bills_api;
  end if;
end $$;
