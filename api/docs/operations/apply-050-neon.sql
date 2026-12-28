-- 050 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no
-- meta-commands, no node. It is the same statements as api/sql/050_admin_client_stats_live_bills.sql, followed by
-- the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- 050 redefines `admin_client_stats` so the admin customer list stops counting the
-- trash: the function joined `tbill_purchases` with no filter while the wallet reads
-- `deleted_at is null`, so one account read "no bills" in the wallet and "7 bills"
-- on the account page. The function itself has existed since 002, so this file only
-- replaces its body and repeats the grant; no table is locked.
--
-- The checksum below is the SHA-256 of api/sql/050_admin_client_stats_live_bills.sql's bytes (UTF-8, LF, no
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

-- 050: `admin_client_stats` counts live bills only.
--
-- The customer list and the account page showed «عدد الأذون» and «القيمة الاسمية»
-- counting the trash: the function joined `tbill_purchases` with no filter, while
-- the wallet reads `deleted_at is null`. The same payload therefore said "no bills"
-- in the wallet and "7 bills, 3,075,000 nominal" on the account page for one
-- account whose live ledger was empty.
--
-- The filter belongs in the JOIN condition and not in WHERE: in WHERE it would turn
-- the left join into an inner join and drop every account that has no bills at all
-- from the list, which is the opposite of what the admin screen needs.
--
-- `create or replace` keeps the grants the first version had; they are repeated
-- below, guarded on the role, because a database built by hand may not have it.
create or replace function admin_client_stats()
returns table (account_id uuid, bills integer, nominal double precision)
language sql
security definer
set search_path = public
as $$
  select a.id,
         count(b.id)::integer,
         coalesce(sum(b.face_value), 0)::double precision
    from accounts a
    left join tbill_purchases b
      on b.account_id = a.id
     and b.deleted_at is null
   group by a.id
$$;

-- Check it before trusting it: the count for an account must equal what its wallet
-- shows, not what its trash holds.
--   select count(*) from tbill_purchases where account_id = '<id>' and deleted_at is null;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function admin_client_stats() to bills_api;
  end if;
end $$;

-- The ledger row. The runner (api/scripts/migrate.mjs) records this itself when it
-- applies a file; pasting by hand has to record it here, or the next run would try
-- 050 again - harmless, every statement above is idempotent, but the ledger would
-- stop being the record of what ran.
do $$
declare
  recorded text;
  expected constant text := '0f1c52eb64e0d56b75a73a15d614bcd5ba430ca439ce6de728950c9fca8b6457';
begin
  select checksum into recorded from schema_migrations where version = '050_admin_client_stats_live_bills.sql';
  if recorded is not null and recorded <> expected then
    raise exception '050 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('050_admin_client_stats_live_bills.sql', expected);
  end if;
end $$;

commit;
