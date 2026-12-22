import type { Env } from '../env';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { calculateFeeSettings, readFeeSettings } from '../fee-settings';
import { TENORS, cairoToday } from '../market';
import {
  AMOUNT_STEP,
  FACE_VALUE_MAX,
  assertAmountInput,
  feesTotal,
  maturityDate,
  netAfterFees,
  netAtMaturity,
  primaryYieldOf,
  round2,
} from '../money';
import type { RequestContext } from '../request-context';
import { requireReadable, requireWritable, requireSession } from './auth';
import { isReadOnly } from '../accounts';

/**
 * POST /v1/ledger/investment-preview: «لو استثمرت».
 *
 * One amount, the four tenors, the newest yield of each. The app shows the
 * answer as the server states it: the arithmetic (the discount price, the tax,
 * the three fees, what lands at maturity) is the same code the calculator and
 * the wallet use, so the comparison card cannot disagree with them by a
 * piaster. Nothing here is a second opinion.
 */
interface Body {
  amount?: unknown;
  taxRate?: unknown;
}

/**
 * Row 22: no artificial ceiling, one rule, said the way it is.
 *
 * The card used to advertise 100,000,000 while the money functions refused a nominal
 * above 10,000,000 - so the advertised limit could never be reached, and the
 * refusal named a field the customer never typed. His decision (22 December): drop
 * the artificial ceiling entirely. The rule is the one a treasury bill follows,
 * positive and a multiple of 25,000, with a single sanity bound at a billion so a
 * mistyped number cannot produce an absurd answer. A hundred million prices.
 */
export const AMOUNT_MAX = FACE_VALUE_MAX;

export async function postInvestmentPreview(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const account = requireReadable(await requireSession(request, env, ctx));
  const body = (await readJson<Body>(request)) ?? {};
  // Row 22: positive, a multiple of 25,000, sanity-bounded at a billion. The same
  // function every other route uses, so the rule cannot differ between screens.
  const amount = assertAmountInput(typeof body.amount === 'number' ? body.amount : Number(body.amount), 'المبلغ');
  // Row 29: an empty or missing tax rate is refused, not silently answered with 20%.
  // A card that says "tax 20%" while the caller never sent one is a number the
  // customer did not ask for and cannot see the source of, and an empty string
  // arrived as 0% - two different silent answers from the same mistake.
  const taxRate = body.taxRate;
  if (typeof taxRate !== 'number' || !Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    throw new ApiError(
      400,
      'tax_rate_required',
      'أرسل نسبة الضريبة صراحةً (رقم من 0 إلى 100).',
    );
  }

  const today = cairoToday();
  const db = ctx.db();
  const settings = await readFeeSettings(db, today);
  const rows = await db.unsafe<{ tenor: number; session_date: string; yield: number }[]>(
    `select distinct on (tenor) tenor, session_date, "yield"::float8 as yield
     from cbe_t_bills
     where tenor = any($1::int[]) and auction_date_key(session_date) is not null
     order by tenor, auction_date_key(session_date) desc nulls last`,
    [[...TENORS]],
  );
  const latest = new Map(rows.map((row) => [row.tenor, row]));

  const tenors = TENORS.map((tenorDays) => {
    const row = latest.get(tenorDays);
    if (!row) {
      return { tenorDays, yieldRate: null, available: false };
    }
    // The amount is what leaves his pocket, so the face value is the amount
    // grown by the discount factor; primaryYield then works back to the same
    // purchase price and gives the tax and the fees from it.
    const denominator = 1 + ((row.yield / 100) * tenorDays) / 365;
    const faceValue = round2(amount * denominator);
    // The nominal here is derived from a valid amount, not typed: it is priced, not
    // re-validated against the input rule (row 22).
    const result = primaryYieldOf({
      faceValue,
      yieldRate: row.yield,
      tenorDays,
      taxRate,
    });
    const fees = calculateFeeSettings(faceValue, tenorDays, settings);
    const grossReturn = round2(result.grossReturn);
    const taxAmount = round2(result.taxAmount);
    return {
      tenorDays,
      available: true,
      yieldRate: row.yield,
      sessionDate: row.session_date,
      purchasePrice: round2(result.purchasePrice),
      faceValue,
      grossReturn,
      taxAmount,
      fees: {
        purchase: fees.purchase,
        redemption: fees.redemption,
        custody: fees.custody,
        total: feesTotal(fees),
      },
      netProfit: netAfterFees(grossReturn, taxAmount, fees),
      netAtMaturity: netAtMaturity(faceValue, taxAmount, fees),
      maturityDate: maturityDate(today, tenorDays),
    };
  });

  return json({
    amount: round2(amount),
    // The rule, for a screen that prints it instead of a number it was built with.
    amountLimit: AMOUNT_MAX,
    amountStep: AMOUNT_STEP,
    taxRate,
    asOf: today,
    tenors,
    feeSettings: {
      effectiveOn: settings.effectiveOn,
      custodyAnnualRate: settings.custodyAnnualRate,
    },
  });
}
