-- 051: a trashed bill can be deleted for good, by the customer who owns it.
--
-- Until now the trash had one action, «استعادة», and nothing else: a bill the
-- customer wanted gone stayed for thirty days and then a cron removed it, and the
-- admin page kept counting it until then. His decision, 23 December: every customer
-- may delete his own trashed bill permanently, with a confirmation that says it
-- cannot be undone.
--
-- A function and not a statement in the Worker, for the reason 021 documents: the
-- API role runs under row-level security with `app.account_id` set per transaction,
-- and a delete that depends on that setting can silently match zero rows. Security
-- definer, one account, one id, and the row must already be in the trash - a live
-- bill is never reachable from here, whatever the caller sends.
--
-- Returns true when a row was removed. The caller turns false into a 404, so a
-- second tap or another account's id answers the same way: "not in the trash".
create or replace function delete_trashed_bill(p_account uuid, p_bill_id integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  removed integer;
begin
  if p_account is null or p_bill_id is null then
    return false;
  end if;

  delete from tbill_purchases
   where id = p_bill_id
     and account_id = p_account
     and deleted_at is not null;

  get diagnostics removed = row_count;
  return removed > 0;
end
$$;

revoke all on function delete_trashed_bill(uuid, integer) from public;

do $$ begin
  if exists (select 1 from pg_roles where rolname = 'bills_api') then
    grant execute on function delete_trashed_bill(uuid, integer) to bills_api;
  end if;
end $$;
