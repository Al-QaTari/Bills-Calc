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
  // In piasters, and the multiple is tested on the value as it arrived. Rounding
  // first let 24,999.999 through: it rounds to 2,500,000 piasters - exactly the
  // step - while the nominal that gets stored is still 24,999.999, so the row and
  // the rule disagree and every later figure is a piaster out. A value that is not
  // a whole number of piasters is not money, and it is refused as a step error
  // because that is the rule it breaks.
  const piasters = value * 100;
  if (Math.abs(piasters - Math.round(piasters)) > 1e-6) {
    throw new ApiError(
      400,
      'amount_step',
      `المبلغ لازم يكون من مضاعفات ${groupThousands(AMOUNT_STEP)} جنيه، بحد أقصى ${groupThousands(FACE_VALUE_MAX)} جنيه.`,
    );
  }
  if (Math.round(piasters) % (AMOUNT_STEP * 100) !== 0) {
    throw new ApiError(
      400,
      'amount_step',
      `المبلغ لازم يكون من مضاعفات ${groupThousands(AMOUNT_STEP)} جنيه، بحد أقصى ${groupThousands(FACE_VALUE_MAX)} جنيه.`,
    );
  }
  return value;
}

const PURCHASE_FEE_RATE = 0.000025; // 2.5 per 100,000 (0.0025%), capped at 1,000
const PURCHASE_FEE_CAP = 1000;
const REDEMPTION_FEE_RATE = 0.001; // 1 per 1,000
const REDEMPTION_FEE_CAP = 1000;
const CUSTODY_ANNUAL_RATE = 0.0002; // 0.02% a year

/**
 * The secondary sale's own fee, from NBE's published tariff for treasury bills:
 * one line covers buying and selling, «بيع أو شراء أذون الخزانة: ٢٫٥ في المية
 * ألف بحد أقصى ١٠٠٠» - 2.5 per 100,000, 0.000025 of face, capped at 1,000, and no
 * floor. It is the same rate as the purchase fee, because it is the same line of
 * the sheet. 063 read that line as 2.5 per 10,000 and set 0.00025; 068 puts the
 * row back.
 * There is no redemption fee on a sale before maturity: the buyer, not the
 * seller, is paid the face value at maturity, so only this fee and the custody
 * fee come off a sale.
 */
const SALE_FEE_RATE = 0.000025;
const SALE_FEE_MIN = 0;
const SALE_FEE_MAX = 1000;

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
  /** The bill this sale is for, when there is one: its stored fees are used. */
  billId?: number;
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
  /** What the bill cost to buy, in the settings this sale was priced with. */
  purchaseFee: number;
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
  const magnitude = Math.abs(value);
  const shifted = Math.round(Number(`${magnitude}e2`));
  if (!Number.isFinite(shifted)) {
    // `String` writes a magnitude below 1e-6 or at/above 1e21 in exponent form
    // ('1e-7', '1e+21'), and appending 'e2' to that is not a number: the old line
    // returned NaN for a value of one ten-millionth. Multiplying is exact enough at
    // those magnitudes - the result is either zero piasters or far outside anything
    // this code prices - and it keeps the function total.
    return (sign * Math.round(magnitude * 100)) / 100;
  }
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

/**
 * The four tenors the market publishes, and the only ones a request may name.
 *
 * The app offers exactly these (lib/core/calculator.dart:7). The server used to
 * accept anything from 1 to 1000 after `Math.trunc`, so 100 was stored as a bill
 * with a maturity no auction calendar has, and 91.9 was silently turned into 91 -
 * the customer's own number changed without a word. Stored rows are not put
 * through this: an imported or historical bill keeps the tenor it was recorded
 * with, which is why the rule lives at the request boundary and not in
 * `computeBill`.
 */
export const TENOR_CHOICES: readonly number[] = [91, 182, 273, 364];

export function assertTenorInput(value: unknown): number {
  // A number, not something that becomes one: every other typed field in this file
  // asks the same, and '91' from a hand-written client is a client to fix, not a
  // tenor to guess at.
  const tenor = value;
  if (typeof tenor !== 'number' || !Number.isFinite(tenor) || !TENOR_CHOICES.includes(tenor)) {
    throw new ApiError(
      400,
      'invalid_tenor',
      `الأجل لازم يكون واحد من ${TENOR_CHOICES.join(' أو ')} يوم.`,
    );
  }
  return tenor;
}

/**
 * The ceiling for a typed yield, in percent a year.
 *
 * Egyptian treasury-bill yields have run between roughly 20% and 30% through
 * 2024-2026, and the app's own market screen shows the same band. 100% is not a
 * rate anyone is offered: it is the point past which the arithmetic stops being a
 * price (a one-year bill would sell for half its face) and starts being a way to
 * make the purchase price vanish and the profit and tax with it.
 */
export const YIELD_MAX = 100;

export function assertYieldInput(value: unknown): number {
  return assertNumber(value, 'yieldRate', { min: 0, exclusiveMin: true, max: YIELD_MAX });
}

/**
 * The secondary market's yield ceiling, half the primary's.
 *
 * One ceiling per quantity across both products: the primary calculator offers
 * 50% (ui/primary_yield_calculator.py), so the secondary one stops at the same
 * place instead of accepting anything up to 100%. A rate past this is not a
 * price anyone is offered, and on this screen it would make the sale look like
 * a windfall. The message names the field and the ceiling in Arabic.
 */
export const SECONDARY_YIELD_MAX = 50;

export function assertSecondaryYieldInput(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > SECONDARY_YIELD_MAX
  ) {
    throw new ApiError(
      400,
      'invalid_input',
      `معدل العائد الثانوي لازم يكون أكبر من صفر وأقل من أو يساوي ${SECONDARY_YIELD_MAX}%.`,
    );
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
    yieldRate: assertYieldInput(input.yieldRate),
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
function primaryYieldOf(input: PrimaryInput): PrimaryResult {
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
  /**
   * The purchase fee the bill was charged when it was bought. A sale's profit is
   * measured against what the bill cost, and that includes this fee - it is money
   * he paid out, not a figure that only exists at maturity. The wallet has always
   * subtracted it (saleProfit, from the row's stored purchaseFee); the card did
   * not, and the two screens sat a fee apart.
   */
  purchaseRate?: number;
  purchaseCap?: number;
  /**
   * The purchase fee actually stored on a bill, when the sale is priced against
   * one. What the bill cost is a fact about that bill, not about today's rates:
   * the rate changed on 2026-12-29, so a bill bought before it paid a tenth of
   * what the current row would charge.
   */
  storedPurchaseFee?: number;
}

export const DEFAULT_SALE_FEE_SETTINGS: SaleFeeSettings = {
  saleRate: SALE_FEE_RATE,
  saleMin: SALE_FEE_MIN,
  saleMax: SALE_FEE_MAX,
  custodyAnnualRate: CUSTODY_ANNUAL_RATE,
  purchaseRate: PURCHASE_FEE_RATE,
  purchaseCap: PURCHASE_FEE_CAP,
};

export function secondarySale(raw: SecondaryInput, settings: SaleFeeSettings = DEFAULT_SALE_FEE_SETTINGS): SecondaryResult {
  const faceValue = assertNumber(raw.faceValue, 'faceValue', {
    min: 0,
    exclusiveMin: true,
    max: FACE_VALUE_MAX,
  });
  // The same ceiling the primary route puts on a typed yield: past 100% the
  // arithmetic stops being a price, and on this screen it would turn the profit
  // into a nonsense figure he could read and act on.
  const originalYield = assertYieldInput(raw.originalYield);
  const originalTenorDays = assertNumber(raw.originalTenorDays, 'originalTenorDays', { min: 0, exclusiveMin: true });
  const holdingDays = assertNumber(raw.holdingDays, 'holdingDays', { min: 0, exclusiveMin: true });
  const secondaryYield = assertSecondaryYieldInput(raw.secondaryYield);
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
  // The purchase fee belongs here: the profit of a sale is what the sale brought
  // in minus what the bill cost, and the bill cost the price plus this fee. Without
  // it the card said 125 more than the wallet on a 500,000 bill - the fee he had
  // already paid, counted on one screen and not on the other.
  const purchase =
    settings.storedPurchaseFee !== undefined
      ? round2(settings.storedPurchaseFee)
      : round2(
          Math.min(
            faceValue * (settings.purchaseRate ?? PURCHASE_FEE_RATE),
            settings.purchaseCap ?? PURCHASE_FEE_CAP,
          ),
        );
  const fees = round2(sale + custody + purchase);
  // The same function the wallet calls for a sold bill (saleProfit, below), with
  // the same parts: one subtraction, rounded once at the end. The card used to
  // subtract `fees`, a sum of rounded parts, from an unrounded gross - so the
  // card and the wallet could land a piastre apart on the same sale.
  const netProfit = saleProfit({
    saleNet: saleNetOf(salePrice, taxAmount),
    purchasePrice: originalPurchasePrice,
    purchaseFee: purchase,
    custodyFee: custody,
    saleFee: sale,
  });
  const periodYieldPercent = originalPurchasePrice > 0 ? (netProfit / originalPurchasePrice) * 100 : 0;

  return {
    originalPurchasePrice,
    salePrice,
    grossProfit,
    taxAmount,
    saleFee: sale,
    custodyFee: custody,
    purchaseFee: purchase,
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
/**
 * The largest gap allowed between a bill's maturity and issue + tenor.
 *
 * The maturity is the bill's own, not always issue + tenor: the 336- and
 * 357-day tenors are shown as 364 (and the reverse), which is up to 28 days
 * apart. The contradiction the audit found - a 364-day bill saved with a
 * 30-day maturity - is 334 days apart. 31 sits far from both ends: it allows
 * the fold and refuses the contradiction. The same number lives in ledger.py
 * (MATURITY_TOLERANCE_DAYS); the two must move together.
 */
export const MATURITY_TOLERANCE_DAYS = 31;

/** null when the maturity is issue + tenor within the fold, else the Arabic reason. */
export function maturityProblem(
  issueIso: string,
  tenorDays: number,
  maturityIso: string,
): string | null {
  const expected = maturityDate(issueIso, tenorDays);
  const difference = Math.abs(
    Math.round((Date.parse(maturityIso) - Date.parse(expected)) / 86_400_000),
  );
  if (difference <= MATURITY_TOLERANCE_DAYS) return null;
  return (
    'الاستحقاق لازم يكون تاريخ الإصدار + الأجل: ' +
    `المتوقع ${expected} والأجل ${Math.trunc(tenorDays)} يومًا، ` +
    `والمسجّل ${maturityIso} بفارق ${difference} يومًا.`
  );
}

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
