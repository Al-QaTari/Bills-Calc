-- 063 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once, after 062. It is the
-- same statements as api/sql/063_fee_settings_purchase_rate.sql, followed by the
-- ledger row, inside one transaction.
--
-- The checksum below is the SHA-256 of api/sql/063_fee_settings_purchase_rate.sql's
-- bytes (UTF-8, LF, no normalisation).
--
-- Nothing is destroyed: the 1900-01-01 row stays, and every bill already stored
-- keeps the fees it was recorded with. Only calculations dated 2026-12-29 or later
-- take 0.025%.

begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

do $$
declare
  recorded text;
  expected constant text := 'de41ea6f0954cd8fdff67f51e6a77c0514cf168cbfaa5ea91ff23d15ee1350d5';
begin
  select checksum into recorded from schema_migrations where version = '063_fee_settings_purchase_rate.sql';
  if recorded is not null and recorded <> expected then
    raise exception '063_fee_settings_purchase_rate.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('063_fee_settings_purchase_rate.sql', expected);
  end if;
end $$;

commit;
