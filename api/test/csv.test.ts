import { unzipSync, strFromU8 } from 'fflate';
import { billsXlsx } from '../src/xlsx';
import { describe, expect, it } from 'vitest';
import { CSV_HEADERS, billsCsv, billsCsvBytes } from '../src/csv';
import type { BillRow } from '../src/ledgerView';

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

const lines = (csv: string) => csv.split('\r\n');

describe('the ledger as CSV', () => {
  it('labels maturity and sales, and keeps XLSX notes as text, not formulas', () => {
    const rows = [bill({ note: '=27+1' }), bill({ soldOn: '2027-01-20', saleNet: 490000 })];
    const parts = lines(billsCsv(rows));
    expect(parts[0]).toContain('أساس الربح');
    expect(parts[1]).toMatch(/,استحقاق$/);
    expect(parts[2]).toMatch(/,بيع$/);
    const archive = unzipSync(billsXlsx(rows));
    const sheet = strFromU8(archive['xl/worksheets/sheet1.xml']!);
    expect(sheet).toContain('rightToLeft="1"');
    expect(sheet).toContain('أساس الربح');
    expect(sheet).toContain('>=27+1</t>');
    expect(sheet).not.toContain('<f>');
    // The nominal cell carries the money style (s="2"), so the tag has an
    // attribute between the reference and the value.
    expect(sheet).toMatch(/<c r="C2" s="\d+"><v>500000<\/v><\/c>/);
  });
  it('writes one header and one line per bill, with the same number of columns', () => {
    const csv = billsCsv([bill(), bill({ id: 'b2' })]);
    const rows = lines(csv);
    expect(rows).toHaveLength(3);
    for (const line of rows) {
      expect(line.split(',').length).toBe(CSV_HEADERS.length);
    }
  });

  it('starts with the Excel byte-order mark', () => {
    expect(billsCsvBytes([bill()]).startsWith('\uFEFF')).toBe(true);
    expect(billsCsv([bill()]).startsWith('\uFEFF')).toBe(false);
  });

  it('writes his date format, and plain numbers a spreadsheet can read', () => {
    const [, row] = lines(billsCsv([bill()]));
    const cells = row!.split(',');
    expect(cells[1]).toBe('10/12/2026'); // تاريخ الشراء
    expect(cells[5]).toBe('10/12/2026'); // تاريخ الإصدار
    expect(cells[6]).toBe('11/03/2027'); // تاريخ الاستحقاق
    expect(cells[2]).toBe('500000'); // no thousands separator
  });

  it('says the status in words, not in a null', () => {
    const [open, sold, settled] = lines(
      billsCsv([
        bill({ id: 'open' }),
        bill({ id: 'sold', soldOn: '2027-01-20', salePrice: 480_000, saleTax: 900, saleNet: 4_970 }),
        // A settled bill needs the credit date AND the actual tax, both confirmed
        // from the statement - the rule both surfaces share since row 21. A credit
        // date alone is still an open bill.
        bill({
          id: 'settled',
          actualCreditDate: '2027-03-11',
          actualTaxDebit: 5_895.89,
          confirmedFields: 'credit_date,tax,proceeds',
        }),
      ]),
    ).slice(1);

    // By header, not by position: the sheet gained a column (عمولة البيع, 053) and
    // a hard-coded index would fail for a reason that has nothing to do with the
    // status. The column set itself is pinned by CSV_HEADERS above.
    const status = CSV_HEADERS.indexOf('الحالة');
    expect(status).toBeGreaterThan(0);
    expect(open!.split(',')[status]).toBe('مفتوح');
    expect(sold!.split(',')[status]).toBe('مباع');
    expect(settled!.split(',')[status]).toBe('مستلم');
  });

  it('quotes a note that would break the file, and leaves an ordinary one alone', () => {
    const rows = lines(
      billsCsv([bill({ note: 'شراء, ثم بيع' }), bill({ note: 'شراء، ثم بيع' }), bill({ note: 'عادي' })]),
    ).slice(1);
    // An ASCII comma is the delimiter, so that cell must be quoted.
    expect(rows[0]).toContain('"شراء, ثم بيع"');
    // The Arabic comma is not the delimiter: quoting it would only add noise.
    expect(rows[1]).toContain(',شراء، ثم بيع,');
    expect(rows[2]).toContain(',عادي,');
  });

  it('doubles a quote inside a quoted cell', () => {
    const csv = billsCsv([bill({ note: 'قال "لا" ثم خرج' })]);
    expect(csv).toContain('"قال ""لا"" ثم خرج"');
  });

  it('writes an empty cell rather than the word null', () => {
    const [, row] = lines(billsCsv([bill()]));
    expect(row).not.toContain('null');
    expect(row).not.toContain('undefined');
  });

  it('still writes the header for an account with no bills', () => {
    const rows = lines(billsCsv([]));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.split(',').length).toBe(CSV_HEADERS.length);
  });
});
