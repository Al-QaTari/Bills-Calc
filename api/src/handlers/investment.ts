import type { Env } from '../env';
import { ApiError } from '../errors';
import { json, readJson } from '../http';
import { calculateFeeSettings, readFeeSettings } from '../fee-settings';
import { TENORS, cairoToday } from '../market';
import {
  FACE_VALUE_MAX,
  feesTotal,
  maturityDate,
  netAfterFees,
  netAtMaturity,
  primaryYield,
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
 * Row 22: the preview advertised 100,000,000 while the money functions refuse a
 * nominal above FACE_VALUE_MAX (10,000,000, from constants.py). So the card
 * accepted an amount the calculator below it would not price. One cap, the one
 * the arithmetic already enforces.
 */
export const AMOUNT_MAX = FACE_VALUE_MAX;

export async function postInvestmentPreview(
  request: Request,
  env: Env,
  ctx: RequestContext,
): Promise<Response> {
  const account = requireReadable(await requireSession(request, env, ctx));
  const body = (await readJson<Body>(request)) ?? {};
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new ApiError(400, 'invalid_input', 'أدخل مبلغًا صحيحًا أكبر من صفر.');
  }
  // A large amount is not an invalid one: it is above what the preview will price,
  // and saying "enter an amount greater than zero" to someone who typed 100 million
  // is the misleading part. The cap gets its own answer, and the message names it.
  if (amount > AMOUNT_MAX) {
    throw new ApiError(
      400,
      'amount_above_limit',
      `أقصى مبلغ للمعاينة ${AMOUNT_MAX.toLocaleString('en-US')} جنيه.`,
    );
  }
  const taxRate = body.taxRate === undefined || body.taxRate === null ? 20 : Number(body.taxRate);
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    throw new ApiError(400, 'invalid_input', 'نسبة الضريبة غير صالحة.');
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
    const result = primaryYield({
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
    taxRate,
    asOf: today,
    tenors,
    feeSettings: {
      effectiveOn: settings.effectiveOn,
      custodyAnnualRate: settings.custodyAnnualRate,
    },
  });
}
