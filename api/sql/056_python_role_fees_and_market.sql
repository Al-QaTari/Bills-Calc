-- 056: what the site reads besides the ledger, for the role it will connect as.
--
-- 032 gave `bills_py` the ledger and its account row; 035 added the three grants the
-- Python side turned out to need. Switching the site's `POSTGRES_URI` to that role
-- would still have broken two things, and one of them silently:
--
--   1. `bill_fee_settings`. The calculator and every ledger card read the live fee
--      row (`ledger.py`, `fee_settings_for`). With no grant and no policy for
--      `bills_py` that read raises, the site catches it, logs a warning and returns
--      `FEE_SETTINGS_FALLBACK` - the hardcoded constants. The site keeps working and
--      shows the wrong fees and the wrong net profit, with nothing on screen to say
--      so. A silent wrong number is worse than an error, which is why the grant and
--      the policy are written together here.
--   2. `cbe_t_bills`. 035 gave SELECT only. The admin panel's «التحديث الشامل» writes
--      the market rows as the same role (`postgres_manager.save_data`, and
--      `backfill_history` for the gaps), so it would have failed at the save with
--      "permission denied for table cbe_t_bills".
--
-- `app_settings` is read by the alert fan-out as a fallback for when
-- `customer_gate_open()` is missing (042). The function is what actually runs, but a
-- grant and a policy cost nothing and turn a future fallback into a read instead of
-- a permission error.
--
-- Same rule as 032: no DELETE, no DDL, no ownership. Both settings tables are under
-- row-level security, so a grant alone would return zero rows - the policy is the
-- half that makes the grant mean anything, and both are repeated for the new role
-- because a policy written `to bills_api` says nothing about `bills_py`.
--
-- Safe to re-run. Guarded on the role and on the tables, like 032 and 035: the role
-- is created in the Neon console on a cold rollout, and `cbe_t_bills` is created by
-- the Python side.

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'bills_py') then
    -- 1. The live fee row, read-only: the site never writes a setting.
    if exists (select 1 from pg_class where relkind = 'r' and relname = 'bill_fee_settings') then
      grant select on bill_fee_settings to bills_py;
      drop policy if exists fees_read_py on bill_fee_settings;
      create policy fees_read_py on bill_fee_settings
        for select to bills_py using (true);
    end if;

    -- 2. The market table the full update writes. No policy: cbe_t_bills has no
    --    row-level security, because every row belongs to the market and to nobody.
    if exists (select 1 from pg_class where relkind = 'r' and relname = 'cbe_t_bills') then
      grant select, insert, update on cbe_t_bills to bills_py;
    end if;

    -- 3. The settings the fan-out falls back to when the function is absent.
    if exists (select 1 from pg_class where relkind = 'r' and relname = 'app_settings') then
      grant select on app_settings to bills_py;
      drop policy if exists app_settings_read_py on app_settings;
      create policy app_settings_read_py on app_settings
        for select to bills_py using (true);
    end if;
  end if;
end $$;

-- Check it before trusting it, connected as bills_py:
--   select purchase_rate from bill_fee_settings order by effective_on desc limit 1;
--     must answer 0.000025 (the row 013 seeds), not an error and not nothing.
--   select count(*) from cbe_t_bills;
--     must answer a number, not "permission denied".
--   select value from app_settings where key = 'multi_account_enabled';
--     must answer a row, not zero rows.
