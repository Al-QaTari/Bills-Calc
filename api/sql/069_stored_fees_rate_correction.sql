-- 069: bills saved at the ten-times purchase rate get their stored fees corrected.
--
-- 063 moved the 2026-12-29 fee row to 0.00025, ten times the sheet's rate, and 068
-- puts that row back to 0.000025. The row was not the only thing affected: every
-- bill saved while the bad row was in force was priced from it, so the purchase fee
-- written into the row - and the sale commission on a bill sold since - is ten
-- times the sheet's rate.
--
-- The rule is narrow on purpose. A row is corrected only when the number stored in
-- it is exactly what the bad formula produced:
--
--     purchase_fee = round2(min(face_value * 0.00025, 1000))
--     sale_fee     = round2(min(face_value * 0.00025, 1000))
--
-- and the bill's issue date is on or after 2026-12-29, the day the bad row took
-- effect. A fee he typed himself from his bank statement does not match that
-- formula to the piastre, so it is never overwritten. A row he marked
-- fees_confirmed is left alone even when it does match: he checked it against the
-- bank, and his confirmation outranks this arithmetic.
--
-- Bills issued before 2026-12-29 are out of scope by the date rule: they were
-- priced from the 1900-01-01 row, which always carried 0.000025, so their fees are
-- already the sheet's rate.
--
-- The comparison carries half a piastre of slack (0.005) because the column is
-- double precision and the cast to numeric can land a hair either side of the
-- rounded figure. Half a piastre is the rounding step itself, so nothing a person
-- could type by hand falls inside it by accident.
--
-- STEP 1 is a preview and changes nothing. Run it alone, read it, then run STEP 2.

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
