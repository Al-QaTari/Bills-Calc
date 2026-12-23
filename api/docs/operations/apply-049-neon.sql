-- 049 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. No psql, no meta-commands,
-- no node. It is the same statements as api/sql/049_snapshot_generation.sql, followed
-- by the ledger row, inside one transaction: if any statement fails, nothing is
-- applied and nothing is recorded.
--
-- The checksum below is the SHA-256 of api/sql/049_snapshot_generation.sql's bytes
-- (UTF-8, LF, no normalisation) at the time this file was written. If a different
-- checksum is already recorded for this version, the block RAISES instead of
-- overwriting it: a database that ran a different 049 is a fact the runner refuses,
-- and the editor must refuse it too.

begin;

-- 049: the snapshot generation moves into the database, where a write cannot
-- fail to move it.
--
-- The generation used to live in Redis: a write queued a bump after its commit,
-- and every reader looked the counter up before it looked for a copy. That left
-- one hole, and it is the hole this file closes. A bump that did not land - Redis
-- refusing, timing out, or answering after the response was lost - left the old
-- generation current, so the copy written under it kept being served until its
-- twenty-second TTL ran out. Nothing in the Worker could tell, because the thing
-- that had to record the write was the thing that had failed.
--
-- A counter in the database cannot fail on its own. The bump runs in the same
-- transaction as the write: if the write commits, the counter moved with it; if
-- the counter cannot move, the write rolls back with it. Redis is then only a
-- store of copies keyed by that counter, and the worst a Redis failure can do is
-- miss - it can no longer decide that a stale copy is current.
--
-- The table holds a counter and nothing else: no customer data, so no policy is
-- needed and the API role reads and writes it directly.

create table if not exists snapshot_generation (
  account_id uuid primary key references accounts(id) on delete cascade,
  version bigint not null default 1,
  bumped_at timestamptz not null default now()
);

comment on table snapshot_generation is
  'One counter per account: the generation of that account''s snapshot (row 10). Bumped inside the transaction that changed the data, so a commit and its invalidation cannot disagree.';

-- The bump: one statement, inside the caller's transaction. Creating the row on
-- first use keeps a write that happens before any snapshot read from having to be
-- special-cased.
create or replace function snapshot_generation_bump(target uuid)
returns void
language sql
as $$
  insert into snapshot_generation (account_id, version, bumped_at)
  values (target, 1, now())
  on conflict (account_id) do update
     set version = snapshot_generation.version + 1,
         bumped_at = now();
$$;

revoke all on function snapshot_generation_bump(uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant select, insert, update on snapshot_generation to bills_api;
    grant execute on function snapshot_generation_bump(uuid) to bills_api;
  end if;
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    -- The Python side writes bills, so it moves the same counter: one mechanism
    -- for both writers, not two.
    grant select, insert, update on snapshot_generation to bills_py;
    grant execute on function snapshot_generation_bump(uuid) to bills_py;
  end if;
end $$;

do $$
declare
  recorded text;
  expected constant text := '8fb79edd93e6e447303bb2f798705758636e8328a2369328ce192adc1de12c16';
begin
  select checksum into recorded from schema_migrations where version = '049_snapshot_generation.sql';
  if recorded is not null and recorded <> expected then
    raise exception '049 is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('049_snapshot_generation.sql', expected);
  end if;
end $$;

commit;
