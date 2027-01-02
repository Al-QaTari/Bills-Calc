-- 068 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. It is the same
-- statements as api/sql/068_fee_settings_rate_correction.sql, followed by the ledger row, inside one transaction.
--
-- The checksum below is the SHA-256 of api/sql/068_fee_settings_rate_correction.sql's bytes (UTF-8, LF, no
-- normalisation).
--
-- Nothing is destroyed: the 1900-01-01 row stays, every bill already stored keeps the fees it was
-- recorded with, and only calculations dated 2026-12-29 or later go back to 0.0025%.

begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

do $$
declare
  recorded text;
  expected constant text := 'b752b239294266053ff28254b2b69445aa088a70e81b6d9bf49c381dcd08af69';
begin
  select checksum into recorded from schema_migrations where version = '068_fee_settings_rate_correction.sql';
  if recorded is not null and recorded <> expected then
    raise exception '068_fee_settings_rate_correction.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('068_fee_settings_rate_correction.sql', expected);
  end if;
end $$;

commit;
