import { describe, expect, it } from 'vitest';
import { walletView, WALLET_PAGE_SIZE } from '../src/ledgerView';
import type { BillRow } from '../src/ledgerView';

function bill(i: number): BillRow {
  const issue = `2026-01-${String((i % 28) + 1).padStart(2, '0')}`;
  return {
    id: `id-${i}`,
    version: 1,
    faceValue: 100000 + i,
    yieldRate: 25,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: 90000,
    grossReturn: 10000,
    taxAmount: 2000,
    issueDate: issue,
    maturityDate: '2026-06-01',
    status: 'open',
    createdAt: `${issue}T00:00:00Z`,
    updatedAt: `${issue}T00:00:00Z`,
    soldOn: null,
    salePrice: null,
    saleTax: null,
    saleNet: null,
    note: null,
    redemptionFee: null,
    custodyFee: null,
    actualPurchaseDebitDate: null,
    actualPurchaseDebit: null,
    actualCreditDate: null,
    actualProceeds: null,
    actualTaxDebit: null,
  } as unknown as BillRow;
}

describe('wallet paging', () => {
  it('sends one page and says where the next one starts', () => {
    const rows = Array.from({ length: 250 }, (_, i) => bill(i));
    const first = walletView(rows, '2026-12-11');
    expect(first.bills.length).toBe(WALLET_PAGE_SIZE);
    expect(first.nextCursor).toBe(String(WALLET_PAGE_SIZE));
    expect(first.billsCount).toBe(250);
  });

  it('the last page has no cursor', () => {
    const rows = Array.from({ length: 120 }, (_, i) => bill(i));
    const second = walletView(rows, '2026-12-11', { offset: 100, limit: 100 });
    expect(second.bills.length).toBe(20);
    expect(second.nextCursor).toBeNull();
  });

  it('the summary still covers every bill, not just the page', () => {
    const rows = Array.from({ length: 250 }, (_, i) => bill(i));
    const page = walletView(rows, '2026-12-11', { offset: 200, limit: 10 });
    const whole = walletView(rows, '2026-12-11', { offset: 0, limit: 250 });
    expect(page.summary).toEqual(whole.summary);
    expect(page.bills.length).toBe(10);
  });

  it('caps a silly limit instead of trusting it', () => {
    const rows = Array.from({ length: 50 }, (_, i) => bill(i));
    expect(walletView(rows, '2026-12-11', { limit: 100000 }).bills.length).toBe(50);
  });
});
