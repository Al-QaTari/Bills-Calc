import { describe, expect, it } from 'vitest';
import { corsHeaders } from '../src/cors';
import { billsCsv } from '../src/csv';
import { AMOUNT_MAX } from '../src/handlers/investment';
import { FACE_VALUE_MAX } from '../src/money';
import type { BillRow } from '../src/ledgerView';

/**
 * Three rows from batch 2, each one line of contract:
 * 13 - the preflight must allow the header the web build actually sends;
 * 22 - the preview's advertised cap must be the cap the arithmetic accepts;
 * 23 - a formula behind leading spaces is still a formula.
 */
describe('row 13: CORS allows the idempotency header the web build sends', () => {
  it('lists idempotency-key in Access-Control-Allow-Headers', () => {
    const allowed = corsHeaders('https://al-qatari.github.io', ['https://al-qatari.github.io']);
    const headers = (allowed['Access-Control-Allow-Headers'] ?? '').toLowerCase();
    expect(headers.split(',').map((h) => h.trim())).toContain('idempotency-key');
  });

  it('still allows the three it allowed before', () => {
    const headers = (corsHeaders(null, [])['Access-Control-Allow-Headers'] ?? '')
      .toLowerCase()
      .split(',')
      .map((h) => h.trim());
    expect(headers).toEqual(expect.arrayContaining(['authorization', 'content-type', 'if-none-match']));
  });
});

describe('row 22: the preview cap is the cap the money functions accept', () => {
  it('is FACE_VALUE_MAX, not a larger number of its own', () => {
    expect(AMOUNT_MAX).toBe(FACE_VALUE_MAX);
    // His decision, 22 December: the 10,000,000 ceiling is gone and a billion is a
    // sanity bound, not a product limit. The preview and the money functions must
    // still agree on whichever number it is - that is the defect this row was about.
    expect(AMOUNT_MAX).toBe(1_000_000_000);
  });
});

describe('row 23: a CSV cell that hides a formula behind spaces', () => {
  const row = (note: string): BillRow =>
    ({
      id: 'b1', createdAt: '2026-12-10T10:00:00Z', updatedAt: '2026-12-10T10:00:00Z',
      faceValue: 500000, yieldRate: 25.13, tenorDays: 91, taxRate: 20,
      purchasePrice: 470520.53, grossReturn: 29479.47, taxAmount: 5895.89,
      issueDate: '2026-12-10', maturityDate: '2027-03-11',
      purchaseFee: 12.5, redemptionFee: 500, custodyFee: 24.93, feesConfirmed: false,
      actualPurchaseDebitDate: null, actualPurchaseDebit: null, actualCreditDate: null,
      actualTaxDebit: null, actualFees: null, note,
      soldOn: null, salePrice: null, saleTax: null, saleNet: null, actualProceeds: null,
      confirmedFields: null, version: 1,
    }) as BillRow;

  /** The row as it lands in the file, which is what the spreadsheet opens. */
  const line = (note: string): string => billsCsv([row(note)]).split('\r\n')[1] ?? '';

  it('escapes a formula that starts with spaces', () => {
    expect(line('  =HYPERLINK("http://evil.example")')).toContain(`'  =HYPERLINK`);
  });

  it('escapes the four characters with no space in front of them', () => {
    for (const value of ['=1+1', '+1', '-1', '@SUM(A1)']) {
      expect(line(value)).toContain(`'${value}`);
    }
  });

  it('leaves an ordinary note alone', () => {
    expect(line('إذن نوفمبر')).toContain('إذن نوفمبر');
    expect(line('إذن نوفمبر')).not.toContain("'إذن");
  });
});
