-- 054 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/054_grant_periods.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 054 widens the subscription lengths he can grant (30, 60, 90, 120, 180, 240, 300,
-- 365 days) in both places that knew the old three: the check constraint on
-- access_codes and the guard inside `issue_code_for`. The new list contains the old
-- one, so re-adding the constraint cannot reject a row that was valid before.
--
-- The checksum below is the SHA-256 of api/sql/054_grant_periods.sql's bytes (UTF-8, LF, no
-- normalisation). If a different checksum is already recorded for this version the
-- block RAISES instead of overwriting it, and the runner will refuse it too.
--
-- Safe to paste as plain text: no meta-commands, no client-side variables, the only
-- dollar-quoting is the `do $$ ... $$` blocks, and it ends with `commit;`.

begin;

-- The ledger table, if this database has never been recorded before (the runner
-- creates it, api/src/migrations.ts:81). Same definition, so a later run of the
-- runner finds the table it expects instead of a second one.
create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 054 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := 'b646f2921a85f2bd298178140b7fe44dd275d3847d8014bc0eb6baa337b56a44';
begin
  select checksum into recorded from schema_migrations where version = '054_grant_periods.sql';
  if recorded is not null and recorded <> expected then
    raise exception '054 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('054_grant_periods.sql', expected);
  end if;
end $$;

commit;
