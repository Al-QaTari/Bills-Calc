import { describe, expect, it } from 'vitest';
import {
  billStatus,
  entriesPage,
  expectedNet,
  isHeld,
  netAtMaturityOf,
  sortedEntries,
  walletBill,
  walletView,
  type BillRow,
} from '../src/ledgerView';

const TODAY = '2026-12-11';

function bill(overrides: Partial<BillRow> = {}): BillRow {
  return {
    id: 'b1',
    position: 1,
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
    faceValue: 500_000,
    yieldRate: 25.13,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: 470_520.53,
    grossReturn: 29_479.47,
    taxAmount: 5_895.89,
    issueDate: '2026-12-10',
    maturityDate: '2027-03-11',
    purchaseFee: 12.5,
    redemptionFee: 500,
    custodyFee: 24.93,
    feesConfirmed: false,
    actualPurchaseDebitDate: null,
    actualPurchaseDebit: null,
    actualCreditDate: null,
    actualTaxDebit: null,
    actualFees: null,
    note: null,
    soldOn: null,
    salePrice: null,
    saleTax: null,
    saleNet: null,
    actualProceeds: null,
    confirmedFields: null,
    version: 1,
    ...overrides,
  };
}

describe('expected net profit', () => {
  it('takes the estimated fees off the net return', () => {
    expect(expectedNet(bill())).toBe(23046.15);
  });

  it('ignores the redemption fee on a bill sold before maturity', () => {
    // 028: sale_net is the after-tax cash from the sale (480,000 - 2,000), not a
    // profit. The profit is that cash minus what the bill cost and the fees that
    // were actually paid: 478,000 - 470,520.53 - 37.43.
    const sold = bill({ soldOn: '2027-01-20', salePrice: 480000, saleTax: 2000, saleNet: 478000 });
    expect(expectedNet(sold)).toBe(7442.04);
  });

  it('keeps using the stored estimate, the way ledger.py does', () => {
    // expected_net() in Python subtracts the stored tax_amount, not the figure
    // typed in from the statement; the realised figure comes from a different
    // path once every field is confirmed. Parity matters more than intuition
    // here, because both sides show the same number on the same screen.
    const confirmed = bill({ actualTaxDebit: 6000, confirmedFields: 'tax' });
    expect(expectedNet(confirmed)).toBe(23046.15);
  });
});

describe('what lands at maturity', () => {
  it('is face value minus tax and the fees charged then', () => {
    expect(netAtMaturityOf(bill())).toBe(493579.18);
  });

  it('prefers the statement figures when they exist', () => {
    expect(netAtMaturityOf(bill({ actualTaxDebit: 6000, actualProceeds: 500_000 }))).toBe(493475.07);
  });
});

describe('wallet block', () => {
  const wallet = walletView([bill()], TODAY);

  it('sums the nominal of bills still held', () => {
    expect(wallet.summary.nominal).toBe(500_000);
    expect(wallet.summary.expectedNetProfit).toBe(23046.15);
    expect(wallet.billsCount).toBe(1);
  });

  it('points at the nearest maturity with the days left', () => {
    expect(wallet.upcoming).toEqual({
      tenor: 91,
      netAmount: 493579.18,
      date: '2027-03-11',
      daysLeft: 90,
    });
  });

  it('sends typed movement data without display copy', () => {
    const entries = sortedEntries([bill()], TODAY);
    expect(entries[0]).toMatchObject({ kind: 'purchase', date: '2026-12-10', tenorDays: 91, faceValue: 500000 });
    expect(entries[1]).toMatchObject({ kind: 'maturity', date: '2027-03-11', daysLeft: 90 });
    expect(entries[0]).not.toHaveProperty('title');
    expect(entries[0]).not.toHaveProperty('subtitle');
  });

  it('lists the purchase as a debit and the maturity as a credit', () => {
    const entries = sortedEntries([bill()], TODAY);
    const kinds = entries.map((e) => e.kind);
    expect(kinds).toEqual(['purchase', 'maturity', 'tax', 'redemptionFee']);
    expect(entries[0]).toMatchObject({ amount: -470520.53, isCredit: false, date: '2026-12-10' });
    expect(entries[1]).toMatchObject({ amount: 500000, isCredit: true, date: '2027-03-11' });
  });

  it('drops a sold bill from the held total and shows the sale, not a maturity', () => {
    const sold = bill({ id: 'b2', soldOn: '2027-01-20', saleNet: 5000, salePrice: 480000, saleTax: 1200 });
    const w = walletView([bill(), sold], TODAY);
    expect(w.summary.nominal).toBe(500_000);
    const own = sortedEntries([bill(), sold], TODAY).filter((e) => e.billId === 'b2');
    // The purchase, then the sale: no maturity credit, no maturity tax and no
    // redemption fee for a bill that was sold before it matured.
    expect(own.some((e) => e.kind === 'sale')).toBe(true);
    expect(own.some((e) => e.kind === 'maturity')).toBe(false);
    expect(own.some((e) => e.kind === 'redemptionFee')).toBe(false);
    // ح٠٦: the sale is two movements - the money in and its tax out - and the
    // tax is the sale's own tax, not the maturity's.
    const sale = own.find((e) => e.kind === 'sale');
    const saleTax = own.filter((e) => e.kind === 'saleTax');
    expect(sale).toMatchObject({ amount: 480000, isCredit: true, date: '2027-01-20' });
    expect(saleTax).toHaveLength(1);
    expect(saleTax[0]).toMatchObject({ amount: -1200, isCredit: false, date: '2027-01-20' });
  });

  it('returns an empty wallet without inventing a maturity', () => {
    const empty = walletView([], TODAY);
    expect(empty.summary).toEqual({ nominal: 0, expectedNetProfit: 0 });
    expect(empty.upcoming).toBeNull();
    expect(empty.entries).toEqual([]);
  });

  it('dates an empty wallet by the feed, never by the clock', () => {
    const empty = walletView([], TODAY, {}, '2026-12-19');
    expect(empty.dataUpdatedAt).toBe('2026-12-19');
    // With no feed date either, it says the oldest possible date rather than
    // claiming the page changed this second.
    expect(walletView([], TODAY).dataUpdatedAt).toBe('1970-01-01T00:00:00.000Z');
    // A bill's own last change still wins.
    const withBill = walletView([bill()], TODAY, {}, '2026-12-19');
    expect(withBill.dataUpdatedAt).not.toBe('2026-12-19');
  });

  it('counts a bill whose money already arrived as not held', () => {
    // Settled needs the credit date AND the actual tax, both confirmed - the
    // website's rule. A credit date on its own is a row whose tax was never
    // entered, and it stays held and counted.
    const settled = bill({
      actualCreditDate: '2027-03-11',
      actualTaxDebit: 4000,
      confirmedFields: 'credit_date,tax',
    });
    const w = walletView([settled], TODAY);
    expect(w.summary.nominal).toBe(0);
    expect(w.upcoming).toBeNull();

    const halfDone = bill({ actualCreditDate: '2027-03-11' });
    const still = walletView([halfDone], TODAY);
    expect(still.summary.nominal).toBe(500000);
    expect(isHeld(halfDone)).toBe(true);
  });
});

describe('the bills array the app edits and sells from', () => {
  it('says open, sold or settled itself, so the app never reads a null', () => {
    expect(billStatus(bill())).toBe('open');
    expect(billStatus(bill({ soldOn: '2027-01-20', saleNet: 5000 }))).toBe('sold');
    expect(
      billStatus(
        bill({ actualCreditDate: '2027-03-11', actualTaxDebit: 4000, confirmedFields: 'credit_date,tax' }),
      ),
    ).toBe('settled');
    // A credit date with no confirmed tax is not settled: the website shows it
    // as an open bill past its date, and so does this.
    expect(billStatus(bill({ actualCreditDate: '2027-03-11' }))).toBe('open');
    // A bill past its maturity date that has not been credited is still open.
    expect(billStatus(bill({ maturityDate: '2026-01-01' }))).toBe('open');
    // Sold wins over credited: it left the wallet on the sale, not at maturity.
    expect(
      billStatus(
        bill({
          soldOn: '2027-01-20',
          actualCreditDate: '2027-03-11',
          actualTaxDebit: 4000,
          confirmedFields: 'credit_date,tax',
        }),
      ),
    ).toBe('sold');
  });

  it('carries the version, so PATCH and DELETE have something to send', () => {
    expect(walletBill(bill({ version: 7 })).version).toBe(7);
  });

  it('carries the server own expected net, fees included', () => {
    expect(walletBill(bill()).expectedNet).toBe(23046.15);
    const sold = walletBill(
      bill({ soldOn: '2027-01-20', salePrice: 480000, saleTax: 2000, saleNet: 478000 }),
    );
    expect(sold.expectedNet).toBe(7442.04);
    expect(sold.saleNet).toBe(478000);
    expect(sold.status).toBe('sold');
  });

  it('lists every bill in the wallet block, alongside the movements', () => {
    const view = walletView([bill(), bill({ id: 'b2', version: 3 })], TODAY);
    expect(view.bills).toHaveLength(2);
    expect(view.bills.map((row) => row.id)).toEqual(['b1', 'b2']);
    expect(view.bills[1]!.version).toBe(3);
    // The old fields are untouched.
    expect(view.billsCount).toBe(2);
    // ف٠١: no movements in the snapshot; the log has its own page.
    expect(view.entries).toEqual([]);
    expect(entriesPage([bill(), bill({ id: 'b2' })], TODAY).total).toBeGreaterThan(0);
    expect(view.summary.nominal).toBe(1_000_000);
  });

  it('says whether a bill is still held, next to the status', () => {
    expect(walletBill(bill()).isHeld).toBe(true);
    expect(
      walletBill(
        bill({ actualCreditDate: '2027-03-11', actualTaxDebit: 4000, confirmedFields: 'credit_date,tax' }),
      ).isHeld,
    ).toBe(false);
    // A credit date without the confirmed tax is still held, as on the website.
    expect(walletBill(bill({ actualCreditDate: '2027-03-11' })).isHeld).toBe(true);
    expect(walletBill(bill({ soldOn: '2027-01-20' })).isHeld).toBe(false);
  });
});
