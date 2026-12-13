import { describe, expect, it } from 'vitest';
import { computeBill } from '../src/handlers/ledger';
import { expectedNet, netAtMaturityOf, type BillRow } from '../src/ledgerView';

/**
 * The calculator and the ledger must give one answer. The board review found a
 * bill worth 23,583.57 in the calculator and 23,046.14 in the wallet: the
 * calculator skipped the three fees. Both figures now come from the same
 * functions, and this test fails the moment a second implementation appears.
 */
function rowFromPreview(preview: ReturnType<typeof computeBill>): BillRow {
  return {
    id: 'b1',
    createdAt: '2026-12-12T00:00:00+02:00',
    updatedAt: '2026-12-12T00:00:00+02:00',
    faceValue: 500_000,
    yieldRate: 25.13,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: preview.purchasePrice,
    grossReturn: preview.grossReturn,
    taxAmount: preview.taxAmount,
    issueDate: '2026-12-12',
    maturityDate: preview.maturityDate,
    purchaseFee: preview.fees.purchase,
    redemptionFee: preview.fees.redemption,
    custodyFee: preview.fees.custody,
    salePrice: null,
    saleDate: null,
    saleTax: null,
    saleNet: null,
    soldOn: null,
    actualPurchaseDebit: null,
    actualPurchaseDebitDate: null,
    actualCreditDate: null,
    actualProceeds: null,
    actualTaxDebit: null,
    actualFees: null,
    feesConfirmed: false,
    confirmedFields: '',
    version: 1,
    note: null,
    accountId: 'a1',
  } as unknown as BillRow;
}

describe('the calculator and the wallet agree to the piastre', () => {
  const preview = computeBill({
    faceValue: 500_000,
    yieldRate: 25.13,
    tenorDays: 91,
    taxRate: 20,
    issueDate: '2026-12-12',
  });

  it('the preview counts the fees, it does not stop at the tax', () => {
    expect(preview.fees.purchase + preview.fees.redemption + preview.fees.custody).toBeGreaterThan(0);
    expect(preview.netProfitAfterFees).toBeLessThan(preview.netReturn);
    expect(preview.netProfitAfterFees).toBe(preview.netAfterFees);
  });

  it('a bill built from the preview shows the same expected profit in the wallet', () => {
    expect(expectedNet(rowFromPreview(preview))).toBe(preview.netProfitAfterFees);
  });

  it('a bill built from the preview shows the same money at maturity', () => {
    expect(netAtMaturityOf(rowFromPreview(preview))).toBe(preview.netRecovered);
  });

  it('the same inputs always give the same numbers', () => {
    const again = computeBill({
      faceValue: 500_000,
      yieldRate: 25.13,
      tenorDays: 91,
      taxRate: 20,
      issueDate: '2026-12-12',
    });
    expect(again.netProfitAfterFees).toBe(preview.netProfitAfterFees);
    expect(again.netRecovered).toBe(preview.netRecovered);
  });
});
