-- 064 for the Neon SQL Editor: the migration and its ledger row in ONE transaction.
--
-- Paste this whole file into the SQL Editor and run it once. It is the same
-- statements as api/sql/064_fee_settings_2026_12_29_correction.sql, followed by the ledger row, inside one transaction.
--
-- The checksum below is the SHA-256 of api/sql/064_fee_settings_2026_12_29_correction.sql's bytes (UTF-8, LF, no
-- normalisation).
--
-- Nothing is destroyed: the 1900-01-01 row stays, and every bill already stored keeps the fees it was recorded with. Only calculations dated 2026-12-29 or later take 0.025%.
begin;

create table if not exists schema_migrations (
  version    text primary key,
  checksum   text not null,
  applied_at timestamptz not null default now()
);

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

do $$
declare
  recorded text;
  expected constant text := '72ee8cb44541526825f2c40746884a4202621e0a269de2fc648fd1fda3166bdc';
begin
  select checksum into recorded from schema_migrations where version = '064_fee_settings_2026_12_29_correction.sql';
  if recorded is not null and recorded <> expected then
    raise exception '064_fee_settings_2026_12_29_correction.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('064_fee_settings_2026_12_29_correction.sql', expected);
  end if;
end $$;

commit;
