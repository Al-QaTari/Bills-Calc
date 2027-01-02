-- 068: the 2026-12-29 fee row goes back to 2.5 per 100,000.
--
-- NBE's line for treasury bills is «بيع/شراء أذون خزانة: ٢٫٥ في المية ألف عند
-- التنفيذ، بحد أقصى ١٠٠٠ جنيه»: 2.5 per 100,000, which is 0.0025% of the nominal,
-- cap 1,000, no floor. 013 seeded that correctly (.000025). 063 read the same
-- line as 2.5 per 10,000 and wrote 0.00025 on the 2026-12-29 row, ten times too
-- high, and 064 made sure that row existed. Both are pasted and their bytes are
-- untouched, so this is the migration that carries the correction - the same way
-- 064 carried 063's.
--
-- Only the two rates 063 moved are touched: the purchase rate and the sale
-- commission, which are one line of one sheet. The redemption rate, the custody
-- rate and both caps are copied from the newest row, so this cannot disagree with
-- whatever is set on the fees screen. The 1900-01-01 row is left alone: it
-- already says 0.000025, which is the rate the sheet actually carries.
--
-- No stored bill is rewritten here. purchase_fee and applied_fee_settings are per
-- row, and api/src/handlers/ledger.ts replays a bill with the settings it was
-- recorded with, so a bill priced at the wrong rate keeps its figures until he
-- decides what to do about it.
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
  0.000025,
  redemption_rate,
  custody_annual_rate,
  purchase_cap,
  redemption_cap,
  0.000025,
  sale_min,
  sale_max
from bill_fee_settings
order by effective_on desc
limit 1
on conflict (effective_on) do update
  set purchase_rate = excluded.purchase_rate,
      sale_rate = excluded.sale_rate;
