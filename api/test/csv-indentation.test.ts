import { describe, expect, it } from 'vitest';
import { billsCsv, billsCsvBytes, billSheetCells } from '../src/csv';
import type { BillRow } from '../src/ledgerView';

/**
 * Item 11: the CSV "indentation" item, decided.
 *
 * The council's line reads two ways: cells padded with a leading space (formatting),
 * or formula injection through a cell that starts with = + - @. The second is already
 * handled in src/csv.ts by an apostrophe, so the question was which one was meant.
 *
 * The probe settles it by looking at the bytes: no cell is indented, and the only
 * leading character ever added is that apostrophe, on text that would otherwise be a
 * formula. So there is no indentation defect on the server export, and the item is
 * closed rather than "fixed" - changing a file that is already right would be a
 * change with no defect behind it.
 */
const bill = {
  id: 7,
  createdAt: '2026-01-02',
  faceValue: 500000,
  yieldRate: 25.13,
  tenorDays: 91,
  purchasePrice: 470500,
  grossReturn: 29450,
  taxAmount: 5890,
  purchaseFee: 235.25,
  redemptionFee: 100,
  custodyFee: 50,
  issueDate: '2026-01-02',
  maturityDate: '2026-04-03',
  soldOn: null,
  salePrice: null,
  saleTax: null,
  saleNet: null,
  actualProceeds: null,
  actualCreditDate: null,
  note: 'ملاحظة عادية',
  version: 3,
  accountId: '11111111-1111-4111-8111-111111111111',
  deletedAt: null,
  confirmedFields: '',
  feesConfirmed: false,
} as unknown as BillRow;

describe('the CSV export', () => {
  it('does not indent a single cell', () => {
    const cells = billSheetCells(bill).map((value) => (value === null ? '' : String(value)));
    for (const value of cells) {
      expect(value.startsWith(' '), `cell is indented: ${JSON.stringify(value)}`).toBe(false);
    }
  });

  it('adds nothing but the apostrophe, and only where a cell would be a formula', () => {
    // The escaping happens when the line is built, not in the cell list, so this
    // looks at the bytes that reach the file.
    const formula = { ...bill, note: '=SUM(A1:A9)' } as unknown as BillRow;
    const line = billsCsv([formula]).split('\r\n')[1]!;
    expect(line).toContain("'=SUM(A1:A9)");
    expect(line.split(',').filter((value) => value.startsWith("'"))).toHaveLength(1);

    // A note that is ordinary text is untouched, and the numbers stay numbers.
    const plain = billsCsv([bill]).split('\r\n')[1]!;
    expect(plain).toContain('ملاحظة عادية');
    expect(plain).not.toContain("'");
  });

  it('writes CRLF lines, a byte-order mark, and plain numbers with no separators', () => {
    const csv = billsCsv([bill]);
    expect(csv).not.toContain('\n\n');
    expect(csv.split('\r\n')).toHaveLength(2);
    expect(csv).not.toContain('470,500');
    expect(billsCsvBytes([bill]).startsWith('\uFEFF')).toBe(true);
  });
});
