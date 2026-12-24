-- 054: the subscription lengths he can grant, in one list, in the database too.
--
-- His decision, 24 December: the grant at approval is one, two, four, six, eight or
-- ten months, beside the quarter and the year that were already there. Months are
-- 30 days each here, the same arithmetic the rest of the app uses, so the list is
-- 30, 60, 90, 120, 180, 240, 300 and 365 days.
--
-- Two places in the database knew the old three (30, 90, 365) and both are widened
-- here: the check constraint on the column, and the guard inside `issue_code_for`.
-- The function is replaced, not overloaded - a second function with the same name
-- would let a caller reach the old guard.
--
-- 030 is not edited: a migration that already ran is a fact, and the ledger records
-- its checksum. This is the forward change.

alter table access_codes drop constraint if exists access_codes_grant_days_check;

alter table access_codes
  add constraint access_codes_grant_days_check
  check (grant_days is null or grant_days in (30, 60, 90, 120, 180, 240, 300, 365));

create or replace function issue_code_for(
  p_account uuid,
  p_hash text,
  p_ttl_hours integer,
  p_grant_days integer
)
returns table (id text, expires_at text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_grant_days is null
     or p_grant_days not in (30, 60, 90, 120, 180, 240, 300, 365) then
    raise exception
      'grant_days must be one of 30, 60, 90, 120, 180, 240, 300, 365 (got %)',
      p_grant_days
      using errcode = 'check_violation';
  end if;

  update access_codes set revoked_at = now()
   where account_id = p_account and used_at is null and revoked_at is null;

  return query
    insert into access_codes (account_id, code_hash, expires_at, grant_days)
    values (p_account, p_hash, now() + (greatest(p_ttl_hours, 1) || ' hours')::interval, p_grant_days)
    returning access_codes.id::text,
              to_char(access_codes.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"');
end
$$;

revoke all on function issue_code_for(uuid, text, integer, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function issue_code_for(uuid, text, integer, integer) to bills_api;
  end if;
end $$;

-- Check it before trusting it:
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--    where conname = 'access_codes_grant_days_check';
-- must list all eight lengths, and issuing a code with grant_days = 180 must work.
