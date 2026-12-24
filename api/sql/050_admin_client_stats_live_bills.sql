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
