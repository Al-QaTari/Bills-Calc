-- 028: `sale_net` has one meaning - the proceeds after tax - and the old rows are
-- brought onto it.
--
-- The column was written two ways. The API's preview computes `sale_net =
-- sale_price - sale_tax` and `patchBill` refuses a net that is not that figure;
-- the Streamlit sale wrote the calculator's `net_profit`, which is already after
-- the fees. Then `ledger.expected_net` read the column as proceeds and subtracted
-- the fees a second time, and never subtracted the purchase price at all, so a
-- 480,000 sale reported an expected profit of about 479,000.
--
-- The meaning kept is the proceeds after tax: it is what the API preview computes,
-- what the API validation enforces, and what the Python docstring says the column
-- holds. The profit is then computed from it in one place (ledger.expected_net),
-- as proceeds - purchase price - fees.
--
-- This rewrite only touches rows whose stored net is not `sale_price - sale_tax`,
-- which can only be rows the Streamlit side wrote: the API refuses a mismatch, so
-- an API-written row already satisfies the expression and is left alone. Rows with
-- no sale price or no net are untouched.

update tbill_purchases
   set sale_net = round((sale_price - coalesce(sale_tax, 0))::numeric, 2)::double precision
 where sold_on is not null
   and sale_price is not null
   and sale_net is not null
   and abs(sale_net - (sale_price - coalesce(sale_tax, 0))) > 0.01;

-- Check it before trusting it:
--   select count(*) from tbill_purchases
--    where sold_on is not null and sale_price is not null and sale_net is not null
--      and abs(sale_net - (sale_price - coalesce(sale_tax, 0))) > 0.01;
-- must return 0.
