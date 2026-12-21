import { ApiError } from './errors';

/**
 * The money formulas, ported from treasury_core/calculations.py and ledger.py.
 *
 * Python uses Decimal at 100 digits; JavaScript has float64. At the amounts here
 * (a few million EGP) float64 carries about 15 significant digits, so the error
 * is far below one piaster. Everything that is stored or returned is rounded to
 * 2 decimals, which is why the ported tests compare against the Python reference
 * values with a one-piaster tolerance.
 */

export const DAYS_IN_YEAR = 365;
/** ح٠٨: the largest nominal the app accepts, from constants.py (MAX = 10,000,000). */
export const FACE_VALUE_MAX = 10_000_000;
export const DEFAULT_TAX_RATE = 20;

export const PURCHASE_FEE_RATE = 0.000025; // 2.5 per 100,000
export const PURCHASE_FEE_CAP = 1000;
export const REDEMPTION_FEE_RATE = 0.001; // 1 per 1,000
export const REDEMPTION_FEE_CAP = 1000;
export const CUSTODY_ANNUAL_RATE = 0.0002; // 0.02% a year

/**
 * The secondary sale's own fee, from NBE's published tariff for treasury bills:
 * one line covers buying and selling, «بيع/شراء أذون خزانة: ٢.٥ في المية ألف عند
 * التنفيذ، بحد أقصى ١٠٠٠ جنيه» - 0.000025 of face, capped at 1,000, and no floor.
 * There is no redemption fee on a sale before maturity: the buyer, not the
 * seller, is paid the face value at maturity, so only this fee and the custody
 * fee come off a sale.
 */
export const SALE_FEE_RATE = 0.000025;
export const SALE_FEE_MIN = 0;
export const SALE_FEE_MAX = 1000;

export interface PrimaryInput {
  faceValue: number;
  yieldRate: number;
  tenorDays: number;
  taxRate: number;
}

export interface PrimaryResult {
  purchasePrice: number;
  grossReturn: number;
  taxAmount: number;
  netReturn: number;
  totalPayout: number;
  realProfitPercent: number;
}

export interface SecondaryInput {
  faceValue: number;
  originalYield: number;
  originalTenorDays: number;
  holdingDays: number;
  secondaryYield: number;
  taxRate: number;
}

export interface SecondaryResult {
  originalPurchasePrice: number;
  salePrice: number;
  grossProfit: number;
  taxAmount: number;
  saleFee: number;
  custodyFee: number;
  feesTotal: number;
  netProfit: number;
  periodYieldPercent: number;
}

/**
 * Money rounding: half away from zero, so -0.005 becomes -0.01 and 0.005 becomes
 * 0.01. JavaScript's Math.round alone rounds -0.5 towards zero, which would make
 * a debit and a credit round differently.
 */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return value;
  const sign = value < 0 ? -1 : 1;
  // ح٠٤: multiply in decimal, not in binary. `1.005 * 100` is 100.49999999999
  // in float64, so the old `Math.round(x * 100 + EPSILON)` rounded a piaster
  // down; shifting the exponent in the string keeps the decimal digits intact.
  const shifted = Math.round(Number(`${Math.abs(value)}e2`));
  return (sign * Number(`${shifted}e-2`)) as number;
}

function assertNumber(
  value: unknown,
  field: string,
  opts: { min?: number; max?: number; exclusiveMin?: boolean } = {},
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ApiError(400, 'invalid_input', `قيمة غير صالحة في الحقل: ${field}`);
  }
  if (opts.min !== undefined) {
    if (opts.exclusiveMin ? value <= opts.min : value < opts.min) {
      throw new ApiError(400, 'invalid_input', `قيمة غير صالحة في الحقل: ${field}`);
    }
  }
  if (opts.max !== undefined && value > opts.max) {
    throw new ApiError(400, 'invalid_input', `قيمة غير صالحة في الحقل: ${field}`);
  }
  return value;
}

export function validatePrimaryInput(input: PrimaryInput): PrimaryInput {
  return {
    // ح٠٨: a ceiling on the nominal, the same 10,000,000 the desktop app allows.
    faceValue: assertNumber(input.faceValue, 'faceValue', {
      min: 0,
      exclusiveMin: true,
      max: FACE_VALUE_MAX,
    }),
    yieldRate: assertNumber(input.yieldRate, 'yieldRate', { min: 0, exclusiveMin: true }),
    tenorDays: assertNumber(input.tenorDays, 'tenorDays', { min: 0, exclusiveMin: true }),
    taxRate: assertNumber(input.taxRate, 'taxRate', { min: 0, max: 100 }),
  };
}

export function primaryYield(raw: PrimaryInput): PrimaryResult {
  const input = validatePrimaryInput(raw);
  const denominator = 1 + ((input.yieldRate / 100) * input.tenorDays) / DAYS_IN_YEAR;
  if (denominator <= 0) {
    throw new ApiError(400, 'invalid_input', 'قيمة المقام غير صالحة في حساب سعر الشراء');
  }

  const purchasePrice = input.faceValue / denominator;
  const grossReturn = input.faceValue - purchasePrice;
  const taxAmount = grossReturn * (input.taxRate / 100);
  const netReturn = grossReturn - taxAmount;
  const realProfitPercent = purchasePrice > 0 ? (netReturn / purchasePrice) * 100 : 0;

  return {
    purchasePrice,
    grossReturn,
    taxAmount,
    netReturn,
    totalPayout: input.faceValue,
    realProfitPercent,
  };
}

/**
 * The fee settings a sale needs: the commission rate, its floor and ceiling, and
 * the custody rate. They come from bill_fee_settings (fee-settings.ts); the
 * constants below are only the fallback when a caller has no settings row, so
 * that an old snapshot still prices.
 */
export interface SaleFeeSettings {
  saleRate: number;
  saleMin: number;
  saleMax: number;
  custodyAnnualRate: number;
}

export const DEFAULT_SALE_FEE_SETTINGS: SaleFeeSettings = {
  saleRate: SALE_FEE_RATE,
  saleMin: SALE_FEE_MIN,
  saleMax: SALE_FEE_MAX,
  custodyAnnualRate: CUSTODY_ANNUAL_RATE,
};

export function secondarySale(raw: SecondaryInput, settings: SaleFeeSettings = DEFAULT_SALE_FEE_SETTINGS): SecondaryResult {
  const faceValue = assertNumber(raw.faceValue, 'faceValue', {
    min: 0,
    exclusiveMin: true,
    max: FACE_VALUE_MAX,
  });
  const originalYield = assertNumber(raw.originalYield, 'originalYield', { min: 0, exclusiveMin: true });
  const originalTenorDays = assertNumber(raw.originalTenorDays, 'originalTenorDays', { min: 0, exclusiveMin: true });
  const holdingDays = assertNumber(raw.holdingDays, 'holdingDays', { min: 0, exclusiveMin: true });
  const secondaryYield = assertNumber(raw.secondaryYield, 'secondaryYield', { min: 0, exclusiveMin: true });
  const taxRate = assertNumber(raw.taxRate, 'taxRate', { min: 0, max: 100 });

  if (holdingDays >= originalTenorDays) {
    throw new ApiError(400, 'invalid_input', 'أيام الاحتفاظ يجب أن تكون أقل من أجل الإذن الأصلي.');
  }

  const originalPurchasePrice =
    faceValue / (1 + ((originalYield / 100) * originalTenorDays) / DAYS_IN_YEAR);
  const remainingDays = originalTenorDays - holdingDays;
  const salePrice = faceValue / (1 + ((secondaryYield / 100) * remainingDays) / DAYS_IN_YEAR);
  const grossProfit = salePrice - originalPurchasePrice;
  const taxAmount = Math.max((grossProfit * taxRate) / 100, 0);
  // The two fees a sale carries, from the settings in force. No redemption fee:
  // it is charged when the face value is paid out, and on a sale that is the
  // buyer's, not the seller's.
  const sale = round2(Math.min(Math.max(faceValue * settings.saleRate, settings.saleMin), settings.saleMax));
  const custody = round2((faceValue * settings.custodyAnnualRate * holdingDays) / DAYS_IN_YEAR);
  const fees = round2(sale + custody);
  const netProfit = grossProfit - taxAmount - fees;
  const periodYieldPercent = originalPurchasePrice > 0 ? (netProfit / originalPurchasePrice) * 100 : 0;

  return {
    originalPurchasePrice,
    salePrice,
    grossProfit,
    taxAmount,
    saleFee: sale,
    custodyFee: custody,
    feesTotal: fees,
    netProfit,
    periodYieldPercent,
  };
}

/** Estimated fees, same three formulas as ledger.py. */
export function purchaseFee(faceValue: number): number {
  return round2(Math.min(faceValue * PURCHASE_FEE_RATE, PURCHASE_FEE_CAP));
}

export function saleFee(faceValue: number): number {
  return round2(Math.min(Math.max(faceValue * SALE_FEE_RATE, SALE_FEE_MIN), SALE_FEE_MAX));
}

export function redemptionFee(faceValue: number): number {
  return round2(Math.min(faceValue * REDEMPTION_FEE_RATE, REDEMPTION_FEE_CAP));
}

export function custodyFee(faceValue: number, days: number): number {
  return round2((faceValue * CUSTODY_ANNUAL_RATE * days) / DAYS_IN_YEAR);
}

export interface FeeSet {
  purchase: number;
  redemption: number;
  custody: number;
  /** عمولة البيع: بتتخصم في البيع الثانوي بس، ومش داخلة في feesTotal. */
  sale?: number;
}

/** The three estimated fees, from ledger.py's three formulas. */
export function feesFor(faceValue: number, tenorDays: number): FeeSet {
  return {
    purchase: purchaseFee(faceValue),
    redemption: redemptionFee(faceValue),
    custody: custodyFee(faceValue, tenorDays),
  };
}

export function feesTotal(fees: FeeSet): number {
  return round2(fees.purchase + fees.redemption + fees.custody);
}

/**
 * Expected net profit after fees, from ledger.py's expected_net(). The
 * calculator's preview and the wallet's per-bill figure both call this: one
 * function, so the two screens cannot disagree by a piaster.
 */
export function netAfterFees(grossReturn: number, taxAmount: number, fees: FeeSet): number {
  return round2(grossReturn - taxAmount - feesTotal(fees));
}

/** What lands at maturity: face value minus tax and the fees charged then. */
export function netAtMaturity(faceValue: number, taxAmount: number, fees: FeeSet): number {
  return round2(faceValue - taxAmount - fees.redemption - fees.custody);
}

/** Maturity = issue date + tenor days, on the Cairo calendar. */
export function maturityDate(issueIso: string, tenorDays: number): string {
  const [y, m, d] = issueIso.split('-').map(Number) as [number, number, number];
  const base = Date.UTC(y, m - 1, d) + Math.trunc(tenorDays) * 86_400_000;
  return new Date(base).toISOString().slice(0, 10);
}

/** Whole days from one ISO date to another, both on the Cairo calendar. */
export function daysBetween(fromIso: string, toIso: string): number {
  const toUtc = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(toIso) - toUtc(fromIso)) / 86_400_000);
}
