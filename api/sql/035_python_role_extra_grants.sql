-- 035: the three grants 032 was missing, found by the Python side.
--
-- 032 gave bills_py what the Python app's own queries needed, read off its code.
-- The Python agent, building the role switch, found three more, each one a real
-- query on a path 032 did not know about:
--
--   cbe_t_bills          SELECT        - the scraper and the market views read it
--   sent_alerts          INSERT        - 032 granted SELECT and UPDATE only
--   deleted_bill_exports INSERT        - the site's delete writes the recovery copy
--
-- They belong to the same role, so they belong in a migration about that role; 032
-- stays exactly as it was reported, and this file is the correction. No DELETE is
-- added anywhere: the site's delete is soft, and a hard delete from the Python side
-- is not something this deployment does.
--
-- Guarded on table existence, like 032: cbe_t_bills and sent_alerts are created by
-- the Python and scraper side, not by a migration here.

do $$
begin
  if exists (select 1 from pg_class where relkind = 'r' and relname = 'cbe_t_bills') then
    grant select on cbe_t_bills to bills_py;
  end if;

  if exists (select 1 from pg_class where relkind = 'r' and relname = 'sent_alerts') then
    grant select, insert on sent_alerts to bills_py;
  end if;

  if exists (select 1 from pg_class where relkind = 'r' and relname = 'deleted_bill_exports') then
    grant insert on deleted_bill_exports to bills_py;
  end if;
end $$;

-- INSERT only: the site writes a recovery copy and never reads one back, and a
-- SELECT here would let it read another account's copy if a policy were ever
-- widened. RETURNING on that table would therefore be denied, which is the point.
--
-- deleted_bill_exports is under row-level security with an owner policy written
-- `to bills_api`; a policy says nothing about another role, so without this the
-- INSERT is granted and still matches nothing. Same predicate, no admin clause.
drop policy if exists deleted_exports_py on deleted_bill_exports;
create policy deleted_exports_py on deleted_bill_exports
  for insert to bills_py
  with check (account_id = nullif(current_setting('app.account_id', true), '')::uuid);
