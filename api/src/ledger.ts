/**
 * The money, computed once, on the server.
 *
 * A port of the Python primary-yield calculator (`treasury_core/calculations.py`)
 * plus the fee table from `ledger.py`, so a bill stored through the API carries
 * the same numbers the desktop app shows for the same inputs. Pure functions:
 * no database, no clock, no rounding surprises between two call sites.
 */

export const DAYS_IN_YEAR = 365;
export const DEFAULT_TAX_RATE = 20;

/** 2.5 per 100,000 of face value, capped: the custodian's purchase fee. */
export const PURCHASE_FEE_RATE = 0.000025;
export const PURCHASE_FEE_CAP = 1000;
/** 1 per mille of face value, capped: the redemption fee. */
export const REDEMPTION_FEE_RATE = 0.001;
export const REDEMPTION_FEE_CAP = 1000;
/** 0.02% a year of face value, spread over the days the bill is held. */
export const CUSTODY_ANNUAL_RATE = 0.0002;

export interface BillPreviewInput {
  /** The nominal, in EGP. */
  faceValue: number;
  /** Annual yield in percent, e.g. 25.13. */
  yieldRate: number;
  tenorDays: number;
  /** Defaults to 20. */
  taxRate?: number;
  /** Cairo calendar date, YYYY-MM-DD. */
  issueDate: string;
}

export interface BillFees {
  purchase: number;
  redemption: number;
  custody: number;
  total: number;
}

export interface BillPreview {
  /** What the bill costs today: face value minus the discount. */
  purchasePrice: number;
  grossReturn: number;
  taxAmount: number;
  netReturn: number;
  /** Paid at maturity: the face value. */
  totalPayout: number;
  maturityDate: string;
  fees: BillFees;
  /** Net profit after tax and the known fees. */
  netProfitAfterFees: number;
  /** Profit as a percentage of the purchase price. */
  profitRatio: number;
}

/** Money is EGP with two decimals. */
export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + Math.trunc(days));
  return date.toISOString().slice(0, 10);
}

export function estimatePurchaseFee(faceValue: number): number {
  return round2(Math.min(faceValue * PURCHASE_FEE_RATE, PURCHASE_FEE_CAP));
}

export function estimateRedemptionFee(faceValue: number): number {
  return round2(Math.min(faceValue * REDEMPTION_FEE_RATE, REDEMPTION_FEE_CAP));
}

export function estimateCustodyFee(faceValue: number, days: number): number {
  return round2((faceValue * CUSTODY_ANNUAL_RATE * days) / DAYS_IN_YEAR);
}

export class LedgerInputError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'LedgerInputError';
  }
}

/**
 * Every stored figure is computed here, never taken from the client: a
 * tampered app cannot store a fantasy profit.
 */
export function previewBill(input: BillPreviewInput): BillPreview {
  const faceValue = Number(input.faceValue);
  const yieldRate = Number(input.yieldRate);
  const tenorDays = Math.trunc(Number(input.tenorDays));
  const taxRate = input.taxRate === undefined ? DEFAULT_TAX_RATE : Number(input.taxRate);

  if (!Number.isFinite(faceValue) || faceValue <= 0) {
    throw new LedgerInputError('face_value_invalid', 'القيمة الاسمية يجب أن تكون رقمًا موجبًا.');
  }
  if (!Number.isFinite(yieldRate) || yieldRate <= 0) {
    throw new LedgerInputError('yield_invalid', 'معدل العائد يجب أن يكون رقمًا موجبًا.');
  }
  if (!Number.isFinite(tenorDays) || tenorDays <= 0) {
    throw new LedgerInputError('tenor_invalid', 'أجل الإذن يجب أن يكون أكبر من صفر.');
  }
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) {
    throw new LedgerInputError('tax_rate_invalid', 'معدل الضريبة يجب أن يكون بين 0 و100.');
  }
  if (!ISO_DATE.test(input.issueDate)) {
    throw new LedgerInputError('issue_date_invalid', 'تاريخ الإصدار يجب أن يكون بصيغة YYYY-MM-DD.');
  }

  const denominator = 1 + (yieldRate / 100) * (tenorDays / DAYS_IN_YEAR);
  if (denominator <= 0) {
    throw new LedgerInputError('price_invalid', 'قيمة المقام غير صالحة في حساب سعر الشراء.');
  }

  // Each money figure is rounded before the next one is derived from it, so a
  // bill reads the same whether it is previewed or read back from the table:
  // gross - tax is exactly the stored net return, and the sum of the lines is
  // exactly the face value.
  const purchasePrice = faceValue / denominator;
  const grossReturn = round2(faceValue - purchasePrice);
  const taxAmount = round2(grossReturn * (taxRate / 100));
  const netReturn = round2(grossReturn - taxAmount);

  const fees: BillFees = {
    purchase: estimatePurchaseFee(faceValue),
    redemption: estimateRedemptionFee(faceValue),
    custody: estimateCustodyFee(faceValue, tenorDays),
    total: 0,
  };
  fees.total = round2(fees.purchase + fees.redemption + fees.custody);

  return {
    purchasePrice: round2(purchasePrice),
    grossReturn,
    taxAmount,
    netReturn,
    totalPayout: round2(faceValue),
    maturityDate: addDays(input.issueDate, tenorDays),
    fees,
    netProfitAfterFees: round2(netReturn - fees.total),
    profitRatio: purchasePrice > 0 ? round2((netReturn / purchasePrice) * 100) : 0,
  };
}
