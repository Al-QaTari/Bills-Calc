/**
 * The wallet block of the snapshot, derived from the customer's bills.
 *
 * The rules are the ones the desktop ledger already uses (`ledger.py`):
 * expected_net = gross return - tax - the fees we know about, the nominal is
 * the face value of the bills still open, and the nearest maturity is the
 * first open bill that has not matured yet. The client renders these numbers;
 * it never computes them, so two screens cannot disagree.
 */

export interface WalletBill {
  id: string;
  faceValue: number;
  tenorDays: number;
  issueDate: string; // YYYY-MM-DD
  maturityDate: string; // YYYY-MM-DD
  grossReturn: number;
  taxAmount: number;
  /** Gross return minus tax, as the ledger stores it. */
  netReturn: number;
  purchasePrice: number;
  purchaseFee: number | null;
  redemptionFee: number | null;
  custodyFee: number | null;
  /** Set when the bill was sold in the secondary market. */
  soldOn: string | null;
  saleNet: number | null;
  /** Set from the bank statement once the money landed. */
  actualCreditDate: string | null;
  actualTaxDebit: number | null;
}

export interface WalletEntry {
  title: string;
  subtitle: string;
  amount: number;
  isCredit: boolean;
}

export interface WalletBlock {
  summary: { nominal: number; expectedNetProfit: number };
  upcoming: { tenor: number; netAmount: number; date: string; daysLeft: number };
  entries: WalletEntry[];
  dataUpdatedAt: string;
}

export const WALLET_ENTRY_LIMIT = 20;

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function knownFees(bill: WalletBill): number {
  return round2(
    (bill.purchaseFee ?? 0) + (bill.redemptionFee ?? 0) + (bill.custodyFee ?? 0),
  );
}

function isSold(bill: WalletBill): boolean {
  return bill.soldOn !== null;
}

/** Money actually in the account, from the statement. */
function isSettled(bill: WalletBill): boolean {
  return bill.actualCreditDate !== null && bill.actualTaxDebit !== null;
}

export function isOpen(bill: WalletBill): boolean {
  return !isSold(bill) && !isSettled(bill);
}

/**
 * Expected net profit. A sold bill earns its sale proceeds minus the fees that
 * applied; a bill held to maturity earns its stored net return minus the known
 * fees, the same figure the calculator endpoint answers with.
 */
export function expectedNet(bill: WalletBill): number {
  if (isSold(bill) && bill.saleNet !== null) {
    return round2(bill.saleNet - (bill.purchaseFee ?? 0) - (bill.custodyFee ?? 0));
  }
  return round2(bill.netReturn - knownFees(bill));
}

/** What lands in the account at maturity: face value minus tax and fees. */
export function netAtMaturity(bill: WalletBill): number {
  return round2(bill.faceValue - bill.taxAmount - knownFees(bill));
}

function daysBetween(fromIso: string, toIso: string): number {
  const from = Date.parse(`${fromIso}T00:00:00Z`);
  const to = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((to - from) / 86_400_000);
}

function dmy(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

function countedDays(days: number): string {
  if (days === 1) return 'يوم واحد';
  if (days === 2) return 'يومان';
  if (days >= 3 && days <= 10) return `${days} أيام`;
  return `${days} يومًا`;
}

function thousands(value: number): string {
  const rounded = Math.round(Math.abs(value));
  return `${value < 0 ? '-' : ''}${rounded.toLocaleString('en-US')}`;
}

/**
 * Every movement the customer can expect, newest first: the purchase debit at
 * issue, then at maturity the face value in, the tax out and the redemption
 * fee the day after, or the sale proceeds when the bill was sold.
 */
export function walletEntries(bills: WalletBill[]): WalletEntry[] {
  const dated: Array<{ date: string; entry: WalletEntry }> = [];

  for (const bill of bills) {
    const tenor = countedDays(bill.tenorDays);
    dated.push({
      date: bill.issueDate,
      entry: {
        title: `شراء إذن ${tenor}`,
        subtitle: `${dmy(bill.issueDate)} · ${thousands(bill.faceValue)} اسمي`,
        amount: -round2(bill.purchasePrice),
        isCredit: false,
      },
    });

    if (isSold(bill) && bill.saleNet !== null && bill.soldOn !== null) {
      dated.push({
        date: bill.soldOn,
        entry: {
          title: `بيع إذن ${tenor}`,
          subtitle: `${dmy(bill.soldOn)} · بيع في السوق الثانوي`,
          amount: round2(bill.saleNet),
          isCredit: true,
        },
      });
      continue;
    }

    dated.push({
      date: bill.maturityDate,
      entry: {
        title: `استحقاق إذن ${tenor}`,
        subtitle: `${dmy(bill.maturityDate)} · نزول القيمة الاسمية`,
        amount: round2(bill.faceValue),
        isCredit: true,
      },
    });
    dated.push({
      date: bill.maturityDate,
      entry: {
        title: 'خصم الضريبة',
        subtitle: `${dmy(bill.maturityDate)} · ضريبة الإذن`,
        amount: -round2(bill.taxAmount),
        isCredit: false,
      },
    });
    if (bill.redemptionFee !== null && bill.redemptionFee > 0) {
      dated.push({
        date: bill.maturityDate,
        entry: {
          title: 'خصم مصاريف أوراق مالية',
          subtitle: `${dmy(bill.maturityDate)} · رسم الاستحقاق`,
          amount: -round2(bill.redemptionFee),
          isCredit: false,
        },
      });
    }
  }

  // Newest first; the credit lands before the same day's debits.
  dated.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? 1 : -1;
    if (a.entry.isCredit === b.entry.isCredit) return 0;
    return a.entry.isCredit ? -1 : 1;
  });

  return dated.slice(0, WALLET_ENTRY_LIMIT).map((item) => item.entry);
}

export function buildWallet(
  bills: WalletBill[],
  todayIso: string,
  dataUpdatedAt: string,
): WalletBlock {
  const open = bills.filter(isOpen);
  const nominal = round2(open.reduce((sum, bill) => sum + bill.faceValue, 0));
  const expectedNetProfit = round2(open.reduce((sum, bill) => sum + expectedNet(bill), 0));

  const upcomingPool = open
    .filter((bill) => bill.maturityDate >= todayIso)
    .sort((a, b) => (a.maturityDate < b.maturityDate ? -1 : 1));
  // A wallet whose bills have all matured still shows its nearest one rather
  // than an empty card.
  const nearest =
    upcomingPool[0] ??
    open
      .slice()
      .sort((a, b) => (a.maturityDate < b.maturityDate ? 1 : -1))[0] ??
    null;

  return {
    summary: { nominal, expectedNetProfit },
    upcoming: nearest
      ? {
          tenor: nearest.tenorDays,
          netAmount: netAtMaturity(nearest),
          date: nearest.maturityDate,
          daysLeft: daysBetween(todayIso, nearest.maturityDate),
        }
      : { tenor: 0, netAmount: 0, date: todayIso, daysLeft: 0 },
    entries: walletEntries(bills),
    dataUpdatedAt,
  };
}
