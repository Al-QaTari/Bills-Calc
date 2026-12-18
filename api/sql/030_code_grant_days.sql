-- 030: the code carries how long it grants, because he chooses the duration.
--
-- Until now a code proved the account and the activation said nothing about how
-- long it was paid for: the claim set state = 'active' and left paid_until alone,
-- so an activated account could be active with no end date at all, and a customer
-- renewing from readOnly was refused outright (the claim only accepted
-- pendingApproval and expired).
--
-- The grant is a property of the code, not of the claim: he issues a code with a
-- length on it (30, 90 or 365 days), and claiming that code extends the
-- subscription by exactly what the code carries. Nothing defaults. A row issued
-- before this migration has no grant stored, and claiming it fails loudly instead
-- of guessing a length - the admin issues a fresh code, which takes a minute and
-- leaves a record of what was granted.
--
-- Order with the deploy: this file first, then the Worker. The new Worker's issue
-- call passes a fourth argument and the old function does not accept it.

begin;

alter table access_codes add column if not exists grant_days integer;

-- Null is allowed and means "issued before the grant existed": the claim refuses
-- it. Anything else must be one of his three choices.
alter table access_codes drop constraint if exists access_codes_grant_days_check;
alter table access_codes
  add constraint access_codes_grant_days_check
  check (grant_days is null or grant_days in (30, 90, 365));

-- The old three-argument function has to go, not be overloaded: two functions with
-- the same name would let a caller that forgot the grant reach the old one and
-- insert a row with no grant at all.
drop function if exists issue_code_for(uuid, text, integer);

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
  if p_grant_days is null or p_grant_days not in (30, 90, 365) then
    raise exception 'grant_days must be one of 30, 90, 365 (got %)', p_grant_days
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

commit;
