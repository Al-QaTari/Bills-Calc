-- 064: the 2026-12-29 fee row is corrected even when it already exists.
--
-- 063 inserted that row with `on conflict (effective_on) do nothing`. If a row was
-- already sitting on 2026-12-29 - pasted once by hand, or written by the fees screen
-- before the migration ran - the insert did nothing, the old rate stayed, and 063
-- reported success. That is the silent half of the bug 063 was meant to fix: the
-- purchase fee was still 2.5 per 100,000 for anyone whose row was already there.
--
-- This is the same insert with an explicit update of the two rates it is about.
-- The redemption rate, the custody rate and the caps are left exactly as they are,
-- because they belong to whoever set them on the fees screen and this migration is
-- not about them.
--
-- 063's bytes are untouched: it has been pasted, its checksum is in the ledger, and
-- the drift job fails on a file that changed after it was applied. This is the new
-- migration that carries the correction.
--
-- Safe to re-run: one row, keyed by its effective date.

insert into bill_fee_settings (
  effective_on,
  purchase_rate,
  redemption_rate,
  custody_annual_rate,
  purchase_cap,
  redemption_cap,
  sale_rate,
  sale_min,
  sale_max
)
select
  date '2026-12-29',
  0.00025,
  redemption_rate,
  custody_annual_rate,
  purchase_cap,
  redemption_cap,
  0.00025,
  sale_min,
  sale_max
from bill_fee_settings
order by effective_on desc
limit 1
on conflict (effective_on) do update
  set purchase_rate = excluded.purchase_rate,
      sale_rate = excluded.sale_rate;
