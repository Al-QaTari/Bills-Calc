import { daysBetween, netAfterFees, netAtMaturity, round2 } from './money';

/**
 * The wallet block of the snapshot, built from tbill_purchases rows.
 *
 * Every money rule here is ported from ledger.py: expected net profit, the
 * expected timeline, and what actually lands at maturity. Rows arrive with dates
 * already as ISO strings (the SQL casts them), so nothing here parses database
 * formats.
 */

export interface BillRow {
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
}

export type BillStatus = WalletBillView['status'];

/**
 * sold: it went on the secondary market, whatever else is true.
 * settled: the money was credited at maturity.
 * open: still held, whether or not its maturity date has passed.
 */
export function billStatus(row: BillRow): BillStatus {
  if (isSold(row)) return 'sold';
  if (row.actualCreditDate !== null) return 'settled';
  return 'open';
}

export function walletBill(row: BillRow): WalletBillView {
  return {
    id: row.id,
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
  };
}

export interface WalletView {
  summary: { nominal: number; expectedNetProfit: number };
  upcoming: { tenor: number; netAmount: number; date: string; daysLeft: number } | null;
  entries: LedgerEntryView[];
  /** One page of bills: the app appends the next page as he scrolls. */
  bills: WalletBillView[];
  /** Where the next page starts, or null on the last page. */
  nextCursor: string | null;
  dataUpdatedAt: string;
  billsCount: number;
}

/** ف٠١: how many movements one page of the log carries, and the ceiling. */
export const ENTRIES_PAGE_SIZE = 60;
export const ENTRIES_PAGE_MAX = 500;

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

export function isSold(row: BillRow): boolean {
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
    const fees = (row.purchaseFee ?? 0) + (row.custodyFee ?? 0);
    return round2(row.saleNet - fees);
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
  return !isSold(row) && row.actualCreditDate === null;
}

export function timeline(row: BillRow, todayIso: string): LedgerEntryView[] {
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
export const WALLET_PAGE_MAX = 20000;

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

export function walletView(
  rows: BillRow[],
  todayIso: string,
  page: { offset?: number; limit?: number } = {},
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
    nextCursor: nextOffset === null ? null : String(nextOffset),
    dataUpdatedAt: newest ?? new Date().toISOString(),
    billsCount: rows.length,
  };
}


