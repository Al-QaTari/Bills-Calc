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
