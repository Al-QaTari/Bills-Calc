-- 063: the purchase fee is 2.5 per 10,000, not 2.5 per 100,000.
--
-- NBE's tariff for treasury bills is «٢.٥ في المية ألف»: 0.025% of the nominal,
-- capped at 1,000. The 013 seed carried .000025 - 0.0025%, ten times too low - so
-- the ceiling could only be reached at 40,000,000 of nominal and a 5,300,000 bill
-- paid 132.50 instead of 1,000.
--
-- Nothing is rewritten. bill_fee_settings is a history keyed by the day a rate
-- takes effect, and readFeeSettings reads the newest row on or before the date it
-- prices for, so the 1900-01-01 row keeps the rate it always had. A bill already
-- stored replays with the settings it was recorded with (applied_fee_settings,
-- api/src/handlers/ledger.ts), so its figures do not move. Only a calculation
-- dated on or after 2026-12-29 takes the new rate, and the old row stays in the
-- history as the record of what was charged before.
--
-- The sale commission is the same line of the same sheet («بيع أو شراء أذون
-- الخزانة»), so it moves to 0.00025 in this row too: copying the old row would
-- have carried 0.000025 forward. The redemption and custody rates are copied from
-- the newest row rather than typed here, so this migration cannot disagree with
-- whatever he has set on the fees screen.
--
-- Safe to re-run: the row is keyed by its effective date.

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
on conflict (effective_on) do nothing;
