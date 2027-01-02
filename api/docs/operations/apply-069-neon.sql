-- 069 for the Neon SQL Editor: preview first, then the correction.
--
-- Run STEP 1 alone. It changes nothing and prints every row STEP 2 would touch,
-- with the fee it carries now and the fee it should carry. Read the two counts it
-- returns (rows_matching_the_bad_formula and rows_step_2_will_change) before you
-- run anything else.
--
-- Then run STEP 2 on its own: the update, its ledger row, in one transaction.
--
-- The checksum below is the SHA-256 of api/sql/069_stored_fees_rate_correction.sql's
-- bytes (UTF-8, LF, no normalisation). Nothing is deleted: the 1900-01-01 fee row
-- stays, and only bills issued on or after 2026-12-29 whose stored fee still equals
-- the ten-times formula are corrected.

-- ===========================================================================
-- STEP 1 - preview. Run this alone.
-- ===========================================================================

-- STEP 1 - the blast radius: every row STEP 2 would change, with the fee it carries
-- now and the fee it should carry. `will_update` says whether STEP 2 will touch it;
-- a row that matches the bad formula but has fees_confirmed = true shows as skipped.
select
  p.id,
  p.account_id,
  p.issue_date,
  p.face_value,
  p.purchase_fee            as stored_purchase_fee,
  case when abs(p.purchase_fee - round(least(p.face_value * 0.00025, 1000)::numeric, 2)) < 0.005
       then round(least(p.face_value * 0.000025, 1000)::numeric, 2)::double precision
  end                       as corrected_purchase_fee,
  p.sale_fee                as stored_sale_fee,
  case when p.sale_fee is not null
        and abs(p.sale_fee - round(least(p.face_value * 0.00025, 1000)::numeric, 2)) < 0.005
       then round(least(p.face_value * 0.000025, 1000)::numeric, 2)::double precision
  end                       as corrected_sale_fee,
  (p.fees_confirmed = false) as will_update,
  count(*) over ()          as rows_matching_the_bad_formula,
  count(*) filter (where p.fees_confirmed = false) over () as rows_step_2_will_change
from tbill_purchases p
where p.issue_date >= date '2026-12-29'
  and p.purchase_fee is not null
  and (
        abs(p.purchase_fee - round(least(p.face_value * 0.00025, 1000)::numeric, 2)) < 0.005
     or (p.sale_fee is not null
         and abs(p.sale_fee - round(least(p.face_value * 0.00025, 1000)::numeric, 2)) < 0.005)
  )
order by p.issue_date, p.id;


-- ===========================================================================
-- STEP 2 - the correction. Run this after reading STEP 1.
-- ===========================================================================

begin;

-- STEP 2 - the correction. Each column is corrected only where that column still
-- carries the bad formula's number, so a fee that was edited is left as it is.
update tbill_purchases
   set purchase_fee = case
         when abs(purchase_fee - round(least(face_value * 0.00025, 1000)::numeric, 2)) < 0.005
         then round(least(face_value * 0.000025, 1000)::numeric, 2)::double precision
         else purchase_fee
       end,
       sale_fee = case
         when sale_fee is not null
          and abs(sale_fee - round(least(face_value * 0.00025, 1000)::numeric, 2)) < 0.005
         then round(least(face_value * 0.000025, 1000)::numeric, 2)::double precision
         else sale_fee
       end
 where issue_date >= date '2026-12-29'
   and fees_confirmed = false
   and purchase_fee is not null
   and (
        abs(purchase_fee - round(least(face_value * 0.00025, 1000)::numeric, 2)) < 0.005
     or (sale_fee is not null
         and abs(sale_fee - round(least(face_value * 0.00025, 1000)::numeric, 2)) < 0.005)
   );

do $$
declare
  recorded text;
  expected constant text := '404c366383d7dfec771d1001e4e68f0f9a5699a7db24b15782132d11c949a2d8';
begin
  select checksum into recorded from schema_migrations where version = '069_stored_fees_rate_correction.sql';
  if recorded is not null and recorded <> expected then
    raise exception '069_stored_fees_rate_correction.sql is recorded with a different checksum (%) than the file here (%). Do not overwrite it: find out which bytes ran.', recorded, expected;
  end if;
  if recorded is null then
    insert into schema_migrations (version, checksum) values ('069_stored_fees_rate_correction.sql', expected);
  end if;
end $$;

commit;
