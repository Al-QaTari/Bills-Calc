import { daysBetween, netAfterFees, netAtMaturity, round2, saleProfit } from './money';

/**
 * The wallet block of the snapshot, built from tbill_purchases rows.
 *
 * Every money rule here is ported from ledger.py: expected net profit, the
 * expected timeline, and what actually lands at maturity. Rows arrive with dates
 * already as ISO strings (the SQL casts them), so nothing here parses database
 * formats.
 */

export interface BillRow {
  /**
   * The number the app shows: the bill's rank by id among this account's live bills.
   * That is the same order the web wallet numbers by (ledger.py number_rows sorts by
   * id), so both screens show the same number for the same bill, and deleting one
   * closes the gap on both.
   */
  position: number;
  id: string;
  createdAt: string;
  updatedAt: string;
  faceValue: number;
  yieldRate: number;
  tenorDays: number;
  taxRate: number;
  purchasePrice: number;
  grossReturn: number;
  taxAmount: number;
  issueDate: string;
  maturityDate: string;
  purchaseFee: number | null;
  redemptionFee: number | null;
  custodyFee: number | null;
  feesConfirmed: boolean;
  actualPurchaseDebitDate: string | null;
  actualPurchaseDebit: number | null;
  actualCreditDate: string | null;
  actualTaxDebit: number | null;
  actualFees: number | null;
  note: string | null;
  soldOn: string | null;
  salePrice: number | null;
  saleTax: number | null;
  saleNet: number | null;
  /**
   * عمولة البيع المسجلة على الإذن (053). null على إذن اتباع قبل الترحيل ده، أو على
   * إذن لسه ما اتباعش. اختيارية عشان أي صف مبني بإيد في تيست مايلزمهوش يكتبها.
   */
  saleFee?: number | null;
  actualProceeds: number | null;
  confirmedFields: string | null;
  version: number;
}

export interface LedgerEntryView {
  kind: 'purchase' | 'maturity' | 'tax' | 'redemptionFee' | 'sale' | 'saleTax';
  date: string;
  amount: number;
  isCredit: boolean;
  billId: string;
  tenorDays: number;
  faceValue: number;
  daysLeft: number;
}

/**
 * One bill as the app needs it to edit, sell or delete: the row's identity, its
 * version for the optimistic check, and the numbers it may show. `status` is
 * decided here so the app never infers "sold" or "settled" from a null field.
 */
export interface WalletBillView {
  id: string;
  /** The number the app shows, from the server. */
  no: number;
  version: number;
  faceValue: number;
  tenorDays: number;
  yieldRate: number;
  taxRate: number;
  issueDate: string;
  maturityDate: string;
  status: 'open' | 'sold' | 'settled';
  /** Server-computed, fees included. The app never does this arithmetic. */
  expectedNet: number;
  saleNet: number | null;
  actualCreditDate: string | null;
  /**
   * The note he typed. It travels with the bill so an edit that does not touch
   * it cannot erase it: the app used to send the field back empty.
   */
  note: string | null;
  isHeld: boolean;
  /**
   * ج٠٧: the date this bill belongs to in a yearly report, decided here so the
   * app does not decide it again - the sale's date for a sold bill, the day the
   * money landed for a settled one, the maturity while it is still open.
   */
  periodDate: string;
  /**
   * The realized profit from the statement's own numbers, or null while they are
   * incomplete. Only a settled bill can have one. The report's realized total is
   * the sum of these, not of `expectedNet`.
   */
  realizedNet: number | null;
}

export type BillStatus = WalletBillView['status'];

/**
 * sold: it went on the secondary market, whatever else is true.
 * settled: the money was credited at maturity.
 * open: still held, whether or not its maturity date has passed.
 */
/**
 * Settled means the money landed: the credit date AND the actual tax, both
 * confirmed from the statement. It used to mean "a credit date exists", which
 * made a row settled here and open on the website; isHeld then dropped it from
 * the wallet's totals while the website still counted it.
 */
function isSettled(row: BillRow): boolean {
  if (row.actualCreditDate === null || row.actualTaxDebit === null) return false;
  const fields = confirmedFields(row);
  return fields.has('credit_date') && fields.has('tax');
}

export function billStatus(row: BillRow): BillStatus {
  if (isSold(row)) return 'sold';
  if (isSettled(row)) return 'settled';
  return 'open';
}

/** ledger.py's period_date(): the year a bill is reported in. */
function periodDate(row: BillRow): string {
  if (isSold(row) && row.soldOn !== null) return row.soldOn;
  if (isSettled(row) && row.actualCreditDate !== null) return row.actualCreditDate;
  return row.maturityDate;
}

/** ledger.py's realized_net(): the statement's own numbers, or nothing. */
function realizedNet(row: BillRow): number | null {
  if (!isSettled(row)) return null;
  const got = confirmedFields(row);
  if (!CONFIRM_FIELDS.every((field) => got.has(field))) return null;
  if (row.actualPurchaseDebit === null || row.actualFees === null) return null;
  const proceeds = row.actualProceeds ?? row.faceValue;
  return round2(proceeds - row.actualPurchaseDebit - (row.actualTaxDebit ?? 0) - row.actualFees);
}

export function walletBill(row: BillRow): WalletBillView {
  return {
    id: row.id,
    no: row.position,
    version: row.version,
    faceValue: row.faceValue,
    tenorDays: row.tenorDays,
    yieldRate: row.yieldRate,
    taxRate: row.taxRate,
    issueDate: row.issueDate,
    maturityDate: row.maturityDate,
    status: billStatus(row),
    expectedNet: expectedNet(row),
    saleNet: row.saleNet,
    note: row.note,
    actualCreditDate: row.actualCreditDate,
    isHeld: isHeld(row),
    periodDate: periodDate(row),
    realizedNet: realizedNet(row),
  };
}

export interface WalletView {
  summary: { nominal: number; expectedNetProfit: number };
  upcoming: { tenor: number; netAmount: number; date: string; daysLeft: number } | null;
  entries: LedgerEntryView[];
  /** One page of bills: the app appends the next page as he scrolls. */
  bills: WalletBillView[];
  /**
   * Every open bill, unpaged, in the three fields a maturity reminder needs
   * (row 25). The phone scheduled reminders from `bills`, which is one page of a
   * hundred - so with 150 bills the last 50 never reminded anyone. This is not a
   * second wallet: no money, no version, no note, and nothing to edit.
   */
  reminders: WalletReminderView[];
  /** Where the next page starts, or null on the last page. */
  nextCursor: string | null;
  dataUpdatedAt: string;
  billsCount: number;
}

/** ف٠١: how many movements one page of the log carries, and the ceiling. */
const ENTRIES_PAGE_SIZE = 60;
const ENTRIES_PAGE_MAX = 500;

const CONFIRM_FIELDS = [
  'purchase_debit_date',
  'purchase_debit',
  'credit_date',
  'proceeds',
  'tax',
  'fees',
] as const;

export function confirmedFields(row: BillRow): Set<string> {
  if (row.confirmedFields === null) {
    const got = new Set<string>();
    if (row.actualPurchaseDebitDate) got.add('purchase_debit_date');
    if (row.actualPurchaseDebit !== null) got.add('purchase_debit');
    if (row.actualCreditDate) got.add('credit_date');
    if (row.actualTaxDebit !== null) got.add('tax');
    if (row.actualFees !== null) got.add('fees');
    got.add('proceeds');
    return got;
  }
  const known = new Set<string>(CONFIRM_FIELDS);
  return new Set(
    row.confirmedFields
      .split(',')
      .map((s) => s.trim())
      .filter((s) => known.has(s)),
  );
}

function isSold(row: BillRow): boolean {
  return row.soldOn !== null;
}

function rowFees(row: BillRow) {
  return {
    purchase: row.purchaseFee ?? 0,
    redemption: row.redemptionFee ?? 0,
    custody: row.custodyFee ?? 0,
  };
}

/** Expected net profit, exactly as ledger.py's expected_net(). */
export function expectedNet(row: BillRow): number {
  if (isSold(row) && row.saleNet !== null) {
    // saleNet is the after-tax cash from the sale, not a profit: the profit is
    // that cash minus what the bill cost - the price paid, the purchase fee, the
    // custody fee, and the sale commission. One function (money.saleProfit), so
    // the wallet, the yearly total, the CSV and the sheet cannot disagree.
    return saleProfit({
      saleNet: row.saleNet,
      purchasePrice: row.purchasePrice,
      purchaseFee: row.purchaseFee,
      custodyFee: row.custodyFee,
      saleFee: row.saleFee,
    });
  }
  // The same function the calculator's preview calls, so a bill shows one
  // expected profit on both screens.
  return netAfterFees(row.grossReturn, row.taxAmount, rowFees(row));
}

/** What actually lands at maturity: face value minus tax and the fees charged then. */
export function netAtMaturityOf(row: BillRow): number {
  const tax = row.actualTaxDebit ?? row.taxAmount;
  return netAtMaturity(row.faceValue, tax, rowFees(row));
}

export function isHeld(row: BillRow): boolean {
  return !isSold(row) && !isSettled(row);
}

function timeline(row: BillRow, todayIso: string): LedgerEntryView[] {
  const base = { billId: row.id, tenorDays: row.tenorDays, faceValue: row.faceValue };
  const left = (date: string) => Math.max(daysBetween(todayIso, date), 0);
  const purchaseDate = row.actualPurchaseDebitDate ?? row.issueDate;
  const creditDate = row.actualCreditDate ?? row.maturityDate;

  const entries: LedgerEntryView[] = [
    {
      ...base,
      kind: 'purchase',
      date: purchaseDate,
      amount: -round2(row.actualPurchaseDebit ?? row.purchasePrice),
      isCredit: false,
      daysLeft: left(purchaseDate),
    },
  ];

  // A sold bill was closed on the sale date: the money came from the sale, and
  // there is no maturity credit, tax or redemption fee still to come. Emitting
  // both used to show a sale and a full maturity credit for the same bill.
  if (isSold(row) && row.soldOn !== null) {
    entries.push({
      ...base,
      kind: 'sale',
      date: row.soldOn,
      amount: round2(row.salePrice ?? 0),
      isCredit: true,
      daysLeft: left(row.soldOn),
    });
    if ((row.saleTax ?? 0) > 0) {
      entries.push({
        ...base,
        kind: 'saleTax',
        date: row.soldOn,
        amount: -round2(row.saleTax ?? 0),
        isCredit: false,
        daysLeft: left(row.soldOn),
      });
    }
    return entries;
  }

  entries.push({
    ...base,
    kind: 'maturity',
    date: creditDate,
    amount: round2(row.actualProceeds ?? row.faceValue),
    isCredit: true,
    daysLeft: left(creditDate),
  });

  entries.push({
    ...base,
    kind: 'tax',
    date: creditDate,
    amount: -round2(row.actualTaxDebit ?? row.taxAmount),
    isCredit: false,
    daysLeft: left(creditDate),
  });

  if (row.redemptionFee !== null) {
    entries.push({
      ...base,
      kind: 'redemptionFee',
      date: creditDate,
      amount: -round2(row.redemptionFee),
      isCredit: false,
      daysLeft: left(creditDate),
    });
  }
  return entries;
}

/// How many bills one page of the wallet carries. The API accepts up to 20,000
/// bills per account and used to send every one of them with every snapshot,
/// which the phone then built eagerly: fine at ten bills, a freeze at a thousand.
export const WALLET_PAGE_SIZE = 100;
/** ف٠١: the ceiling matches the account's own bill limit (20,000). */
const WALLET_PAGE_MAX = 20000;

/** Every movement of every bill, in the wallet's own order. */
export function sortedEntries(rows: BillRow[], todayIso: string): LedgerEntryView[] {
  const entries: LedgerEntryView[] = [];
  for (const row of rows) {
    for (const entry of timeline(row, todayIso)) entries.push(entry);
  }
  // Past movements newest first, then the ones still to come, soonest first.
  entries.sort((a, b) => {
    const aPast = a.date <= todayIso;
    const bPast = b.date <= todayIso;
    if (aPast !== bPast) return aPast ? -1 : 1;
    if (a.date === b.date) return 0;
    return aPast ? (a.date < b.date ? 1 : -1) : a.date < b.date ? -1 : 1;
  });
  return entries;
}

/**
 * ف٠١: one page of movements, newest first. The snapshot used to carry every
 * movement of every bill, which at twenty thousand bills is eighty thousand
 * rows in a single body; the wallet now asks for them a page at a time.
 */
export function entriesPage(
  rows: BillRow[],
  todayIso: string,
  page: { offset?: number; limit?: number } = {},
): { entries: LedgerEntryView[]; total: number; nextCursor: string | null } {
  const all = sortedEntries(rows, todayIso);
  const offset = Math.max(0, page.offset ?? 0);
  const limit = Math.min(Math.max(1, page.limit ?? ENTRIES_PAGE_SIZE), ENTRIES_PAGE_MAX);
  const slice = all.slice(offset, offset + limit);
  const nextOffset = offset + slice.length < all.length ? offset + slice.length : null;
  return { entries: slice, total: all.length, nextCursor: nextOffset === null ? null : String(nextOffset) };
}

export interface WalletReminderView {
  billId: string;
  faceValue: number;
  maturityDate: string;
  tenorDays: number;
}

/** The three fields a reminder needs, from a bill that is still held. */
function reminderBill(row: BillRow): WalletReminderView {
  return {
    billId: row.id,
    faceValue: row.faceValue,
    maturityDate: row.maturityDate,
    tenorDays: row.tenorDays,
  };
}

export function walletView(
  rows: BillRow[],
  todayIso: string,
  page: { offset?: number; limit?: number } = {},
  /** The market feed's own date, used when there is no bill to date the page. */
  feedDate: string | null = null,
): WalletView {
  const held = rows.filter(isHeld);

  const nominal = round2(held.reduce((sum, row) => sum + row.faceValue, 0));
  const expectedNetProfit = round2(held.reduce((sum, row) => sum + expectedNet(row), 0));

  const next = held
    .map((row) => ({ row, days: daysBetween(todayIso, row.maturityDate) }))
    // A bill that matured last month is not the next maturity; only bills still
    // ahead of today can be.
    .filter((item) => item.days >= 0)
    .sort((a, b) => a.days - b.days)[0];

  // ف٠١: the snapshot carries the summary and the bills, not the movements.
  // The wallet asks /v1/ledger/entries for them a page at a time.
  const entries: LedgerEntryView[] = [];

  const newest = rows.map((row) => row.updatedAt).sort().pop();

  const offset = Math.max(0, page.offset ?? 0);
  const limit = Math.min(Math.max(1, page.limit ?? WALLET_PAGE_SIZE), WALLET_PAGE_MAX);
  const pagedRows = rows.slice(offset, offset + limit);
  const nextOffset = offset + pagedRows.length < rows.length ? offset + pagedRows.length : null;

  return {
    summary: { nominal, expectedNetProfit },
    upcoming: next
      ? {
          tenor: next.row.tenorDays,
          netAmount: netAtMaturityOf(next.row),
          date: next.row.maturityDate,
          daysLeft: next.days,
        }
      : null,
    entries,
    bills: pagedRows.map(walletBill),
    // A bill whose maturity has passed is not a reminder: the phone cannot warn
    // about money that is already due. It stays in the wallet, out of this list.
    reminders: held
      .filter((row) => row.maturityDate >= todayIso)
      .map(reminderBill),
    nextCursor: nextOffset === null ? null : String(nextOffset),
    // When nothing has been recorded there is no change to report. It used to
    // answer `new Date()`, so an empty wallet claimed it had been updated just
    // now; it now dates the page by the feed, and falls back to the oldest
    // possible date rather than inventing one.
    dataUpdatedAt: newest ?? feedDate ?? '1970-01-01T00:00:00.000Z',
    billsCount: rows.length,
  };
}


