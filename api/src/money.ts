import { ApiError } from './errors';
import { groupThousands } from './format';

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
/**
 * ح٠٨, and row 22: the largest amount or nominal any route will calculate.
 *
 * This used to be 10,000,000, copied from constants.py, and it was the ceiling that
 * actually blocked: a customer who wanted to price 100 million was refused, and the
 * preview's own advertised limit could never be reached because the nominal it
 * derived from that amount was rejected first. His decision on 22 December: no
 * artificial ceiling. The rule is positive and a multiple of 25,000 (a treasury
 * bill is issued in those steps), with one sanity bound at a billion so a mistyped
 * number cannot turn into an absurd answer.
 */
export const FACE_VALUE_MAX = 1_000_000_000;
/** The step every amount and nominal must sit on: bills are issued in 25,000s. */
export const AMOUNT_STEP = 25_000;
/** Kept for callers that read it; nothing defaults to it any more (row 29). */
export const DEFAULT_TAX_RATE = 20;

/**
 * The one rule for a typed amount or nominal (row 22).
 *
 * Positive, a multiple of 25,000, and no higher than the sanity bound. The message
 * names the rule, because "قيمة غير صالحة" on a field the customer did type is the
 * answer that made the old ceiling confusing.
 */
export function assertAmountInput(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ApiError(400, 'invalid_input', `أدخل ${field} بمبلغ صحيح أكبر من صفر.`);
  }
  if (value > FACE_VALUE_MAX) {
    throw new ApiError(
      400,
      'amount_above_limit',
      `أقصى مبلغ ${groupThousands(FACE_VALUE_MAX)} جنيه.`,
    );
  }
  // In piasters, so a float that is a hair under 25,000.00 is not rounded in.
  const piasters = Math.round(value * 100);
  if (piasters % (AMOUNT_STEP * 100) !== 0) {
    throw new ApiError(
      400,
      'amount_step',
      `المبلغ لازم يكون من مضاعفات ${groupThousands(AMOUNT_STEP)} جنيه، بحد أقصى ${groupThousands(FACE_VALUE_MAX)} جنيه.`,
    );
  }
  return value;
}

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
    // ح٠٨, row 22: positive, and bounded only by the sanity ceiling. The 25,000 step
    // is an input rule for the routes that take a typed amount (assertAmountInput),
    // not a property of the arithmetic: the reference tests price odd values, and a
    // nominal derived from an amount is not a typed one.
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

/**
 * The arithmetic alone, for a nominal this code derived rather than received.
 *
 * The investment preview grows a face value out of the amount the customer typed.
 * That nominal is a consequence of a valid amount, not an input of its own, so it
 * is priced here without being put through the input rule a second time (row 22).
 */
export function primaryYieldOf(input: PrimaryInput): PrimaryResult {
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

export function primaryYield(raw: PrimaryInput): PrimaryResult {
  return primaryYieldOf(validatePrimaryInput(raw));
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

/**
 * صافي البيع - الكاش اللي دخل من البيع بعد الضريبة، ومش الربح.
 *
 * واحد في مكان واحد، عن قصد: البريكفيو بيبعته، وفحص الحفظ بيقارن بيه، والـPATCH
 * بيشتقّه لما السعر أو الضريبة يتغيّروا، والتصدير بيعرضه. قبل كده الحساب ده كان
 * مكتوب في تلات أماكن، وواحد منهم كان بيخصم العمولة والحفظ كمان، فالبريكفيو كان
 * بيقترح رقم الـendpoint نفسه بيرفضه. التعريف نفسه هو اللي في ترحيل 028
 * (`sale_net = sale_price - sale_tax`).
 */
export function saleNetOf(price: number, tax: number | null | undefined): number {
  return round2(price - (tax ?? 0));
}

/**
 * ربح الإذن المباع: صافي البيع ناقص اللي الإذن كلّفه.
 *
 * التمن، ورسم الشراء، والحفظ، وعمولة البيع - كل واحد مرة واحدة. العمولة كانت
 * ناقصة من الرقم ده: البيع بيسجل السعر والضريبة والصافي، ومحدش كان بيسجل
 * العمولة اللي حاسبة السوق الثانوي حسبتها، فربح الواليت كان أعلى من ربح الكارت
 * بنفس العمولة.
 */
export function saleProfit(input: {
  saleNet: number;
  purchasePrice: number;
  purchaseFee?: number | null;
  custodyFee?: number | null;
  saleFee?: number | null;
}): number {
  return round2(
    input.saleNet -
      input.purchasePrice -
      (input.purchaseFee ?? 0) -
      (input.custodyFee ?? 0) -
      (input.saleFee ?? 0),
  );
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
