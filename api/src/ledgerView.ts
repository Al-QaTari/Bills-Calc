import { custodyFee, daysBetween, redemptionFee, round2 } from './money';
import { purchaseFee } from './money';
import { dmy, groupThousands } from './format';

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
  kind: 'purchase' | 'maturity' | 'tax' | 'redemptionFee';
  /** Ready to render, because the app's ledger model takes strings. */
  title: string;
  subtitle: string;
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
    actualCreditDate: row.actualCreditDate,
    isHeld: isHeld(row),
  };
}

export interface WalletView {
  summary: { nominal: number; expectedNetProfit: number };
  upcoming: { tenor: number; netAmount: number; date: string; daysLeft: number } | null;
  entries: LedgerEntryView[];
  /** One entry per bill, so the app can list, edit, sell and delete without a second call. */
  bills: WalletBillView[];
  dataUpdatedAt: string;
  billsCount: number;
}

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

function knownFeesTotal(row: BillRow): number {
  return (row.purchaseFee ?? 0) + (row.redemptionFee ?? 0) + (row.custodyFee ?? 0);
}

/** Expected net profit, exactly as ledger.py's expected_net(). */
export function expectedNet(row: BillRow): number {
  if (isSold(row) && row.saleNet !== null) {
    const fees = (row.purchaseFee ?? 0) + (row.custodyFee ?? 0);
    return round2(row.saleNet - fees);
  }
  return round2(row.grossReturn - row.taxAmount - knownFeesTotal(row));
}

/** What actually lands at maturity: face value minus tax and the fees charged then. */
export function netAtMaturity(row: BillRow): number {
  const tax = row.actualTaxDebit ?? row.taxAmount;
  const redemption = row.redemptionFee ?? 0;
  const custody = row.custodyFee ?? 0;
  return round2(row.faceValue - tax - redemption - custody);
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
      title: `شراء إذن ${row.tenorDays} يومًا`,
      subtitle: `${dmy(purchaseDate)} · ${groupThousands(row.faceValue)} اسمي`,
      date: purchaseDate,
      amount: -round2(row.actualPurchaseDebit ?? row.purchasePrice),
      isCredit: false,
      daysLeft: left(purchaseDate),
    },
    {
      ...base,
      kind: 'maturity',
      title: `استحقاق إذن ${row.tenorDays}`,
      subtitle:
        left(creditDate) > 0
          ? `${dmy(creditDate)} · باقي ${left(creditDate)} يومًا`
          : dmy(creditDate),
      date: creditDate,
      amount: round2(row.actualProceeds ?? row.faceValue),
      isCredit: true,
      daysLeft: left(creditDate),
    },
    {
      ...base,
      kind: 'tax',
      title: 'خصم الضريبة',
      subtitle: dmy(creditDate),
      date: creditDate,
      amount: -round2(row.actualTaxDebit ?? row.taxAmount),
      isCredit: false,
      daysLeft: left(creditDate),
    },
  ];
  if (row.redemptionFee !== null) {
    entries.push({
      ...base,
      kind: 'redemptionFee',
      title: 'خصم مصاريف أوراق مالية',
      subtitle: dmy(creditDate),
      date: creditDate,
      amount: -round2(row.redemptionFee),
      isCredit: false,
      daysLeft: left(creditDate),
    });
  }
  return entries;
}

export function walletView(rows: BillRow[], todayIso: string): WalletView {
  const held = rows.filter(isHeld);

  const nominal = round2(held.reduce((sum, row) => sum + row.faceValue, 0));
  const expectedNetProfit = round2(held.reduce((sum, row) => sum + expectedNet(row), 0));

  const next = held
    .map((row) => ({ row, days: daysBetween(todayIso, row.maturityDate) }))
    .sort((a, b) => a.days - b.days)[0];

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

  const newest = rows.map((row) => row.updatedAt).sort().pop();

  return {
    summary: { nominal, expectedNetProfit },
    upcoming: next
      ? {
          tenor: next.row.tenorDays,
          netAmount: netAtMaturity(next.row),
          date: next.row.maturityDate,
          daysLeft: next.days,
        }
      : null,
    entries,
    bills: rows.map(walletBill),
    dataUpdatedAt: newest ?? new Date().toISOString(),
    billsCount: rows.length,
  };
}

/** The three estimated fees the preview shows, from ledger.py's three formulas. */
export function feesFor(faceValue: number, tenorDays: number) {
  return {
    purchase: purchaseFee(faceValue),
    redemption: redemptionFee(faceValue),
    custody: custodyFee(faceValue, tenorDays),
  };
}
