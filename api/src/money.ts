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
export const DEFAULT_TAX_RATE = 20;

export const PURCHASE_FEE_RATE = 0.000025; // 2.5 per 100,000
export const PURCHASE_FEE_CAP = 1000;
export const REDEMPTION_FEE_RATE = 0.001; // 1 per 1,000
export const REDEMPTION_FEE_CAP = 1000;
export const CUSTODY_ANNUAL_RATE = 0.0002; // 0.02% a year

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
  netProfit: number;
  periodYieldPercent: number;
}

/**
 * Money rounding: half away from zero, so -0.005 becomes -0.01 and 0.005 becomes
 * 0.01. JavaScript's Math.round alone rounds -0.5 towards zero, which would make
 * a debit and a credit round differently.
 */
export function round2(value: number): number {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round(Math.abs(value) * 100 + Number.EPSILON)) / 100;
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
    faceValue: assertNumber(input.faceValue, 'faceValue', { min: 0, exclusiveMin: true }),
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

export function secondarySale(raw: SecondaryInput): SecondaryResult {
  const faceValue = assertNumber(raw.faceValue, 'faceValue', { min: 0, exclusiveMin: true });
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
  const netProfit = grossProfit - taxAmount;
  const periodYieldPercent = originalPurchasePrice > 0 ? (netProfit / originalPurchasePrice) * 100 : 0;

  return {
    originalPurchasePrice,
    salePrice,
    grossProfit,
    taxAmount,
    netProfit,
    periodYieldPercent,
  };
}

/** Estimated fees, same three formulas as ledger.py. */
export function purchaseFee(faceValue: number): number {
  return round2(Math.min(faceValue * PURCHASE_FEE_RATE, PURCHASE_FEE_CAP));
}

export function redemptionFee(faceValue: number): number {
  return round2(Math.min(faceValue * REDEMPTION_FEE_RATE, REDEMPTION_FEE_CAP));
}

export function custodyFee(faceValue: number, days: number): number {
  return round2((faceValue * CUSTODY_ANNUAL_RATE * days) / DAYS_IN_YEAR);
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
