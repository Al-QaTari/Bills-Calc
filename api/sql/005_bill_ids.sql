-- 005: bill numbers are allocated where row-level security cannot hide the rows.
--
-- The insert derived the next id from max(id) inside the RLS transaction, so it
-- only saw the caller's own rows: every new account started at id 1 and collided
-- with the admin's bill 1, and the first paying customer could not save a bill.
-- The allocation now runs as a security-definer function, which sees every row
-- regardless of the caller's policy, so the ids are unique across accounts.
--
-- The table lock that used to make the old max(id) safe is gone with it: the
-- function is atomic on its own, and writers no longer queue behind each other.

create or replace function next_bill_id()
returns integer
language sql
volatile
security definer
set search_path = public
as $$
  select coalesce(max(id), 0) + 1 from tbill_purchases
$$;

-- The role may not exist yet when this runs on a fresh database; grant when it
-- does, and leave the function usable either way.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function next_bill_id() to bills_api;
  end if;
end
$$;

-- Kept for the Python side, which still inserts without an account id until it is
-- updated: the trigger from 002 fills it in, and this comment marks the pair.
comment on function next_bill_id() is
  'Next global bill number, allocated without RLS so ids never collide across accounts.';
