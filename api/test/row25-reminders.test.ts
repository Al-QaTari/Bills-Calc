import { describe, expect, it } from 'vitest';
import { WALLET_PAGE_SIZE, walletView, type BillRow } from '../src/ledgerView';

/**
 * Row 25: the phone built maturity reminders from the snapshot's wallet page,
 * which is one page of WALLET_PAGE_SIZE bills. With more bills than that, the
 * ones past the first page never reminded anyone. `wallet.reminders` carries
 * every open bill, unpaged, and nothing else.
 */
const TODAY = '2026-12-11';

function bill(n: number, over: Partial<BillRow> = {}): BillRow {
  return {
    id: `b${n}`,
    createdAt: '2026-12-10T10:00:00Z',
    updatedAt: '2026-12-10T10:00:00Z',
    faceValue: 100_000 + n,
    yieldRate: 25,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: 94_000,
    grossReturn: 6_000,
    taxAmount: 1_200,
    issueDate: '2026-12-10',
    maturityDate: '2027-03-11',
    purchaseFee: 2.5,
    redemptionFee: 100,
    custodyFee: 5,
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
    ...over,
  } as BillRow;
}

describe('row 25: reminders are not limited to the wallet page', () => {
  it('carries every open bill, not the hundred on the page', () => {
    const rows = Array.from({ length: 150 }, (_, i) => bill(i + 1));
    const view = walletView(rows, TODAY);
    expect(view.bills).toHaveLength(WALLET_PAGE_SIZE);
    expect(view.reminders).toHaveLength(150);
    expect(new Set(view.reminders.map((r) => r.billId)).size).toBe(150);
  });

  it('leaves out a sold bill and a bill already matured, like the page does', () => {
    const rows = [
      bill(1),
      bill(2, { soldOn: '2026-12-01', salePrice: 99_000, saleTax: 0, saleNet: 99_000 }),
      bill(3, { maturityDate: '2026-01-01', actualCreditDate: '2026-01-01' }),
    ];
    const view = walletView(rows, TODAY);
    expect(view.reminders.map((r) => r.billId)).toEqual(['b1']);
  });

  it('sends only the three fields a reminder needs', () => {
    const view = walletView([bill(1)], TODAY);
    expect(Object.keys(view.reminders[0]!).sort()).toEqual([
      'billId', 'faceValue', 'maturityDate', 'tenorDays',
    ]);
  });
});
