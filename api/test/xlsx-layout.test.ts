import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { billsXlsx } from '../src/xlsx';
import { CSV_HEADERS } from '../src/csv';
import type { BillRow } from '../src/ledgerView';

/**
 * Item 12: the sheet carried no column widths, no frozen header and no number
 * format, so Arabic headers sat on top of the next cell and the money arrived as
 * bare digits. The parts are asserted here as XML, because that is what a
 * spreadsheet reads.
 */
function row(overrides: Partial<BillRow> = {}): BillRow {
  return {
    id: '7',
    createdAt: '2026-12-01T10:00:00.000Z',
    faceValue: 500000,
    yieldRate: 25.13,
    tenorDays: 91,
    taxRate: 20,
    purchasePrice: 470500,
    grossReturn: 29450,
    taxAmount: 5890,
    issueDate: '2026-12-02',
    maturityDate: '2027-03-03',
    purchaseFee: 0,
    redemptionFee: 0,
    custodyFee: 0,
    feesConfirmed: true,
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
    alertedOn: null,
    alertStage: null,
    confirmedFields: null,
    version: 1,
    ...overrides,
  } as BillRow;
}

function parts(bytes: Uint8Array): Record<string, string> {
  const files = unzipSync(bytes);
  return Object.fromEntries(Object.entries(files).map(([name, body]) => [name, strFromU8(body)]));
}

describe('item 12 xlsx layout', () => {
  const files = parts(billsXlsx([row()]));
  const sheet = files['xl/worksheets/sheet1.xml'] ?? '';

  it('sets a width on every column, and none of them is the default', () => {
    const widths = [...sheet.matchAll(/<col min="(\d+)" max="\d+" width="([\d.]+)" customWidth="1"\/>/g)];
    expect(widths).toHaveLength(CSV_HEADERS.length);
    expect(widths.map((match) => Number(match[1]))).toEqual(
      CSV_HEADERS.map((_, index) => index + 1),
    );
    // The note column is the widest, because it holds free text.
    const noteIndex = CSV_HEADERS.indexOf('ملاحظة') + 1;
    expect(widths.find((match) => Number(match[1]) === noteIndex)?.[2]).toBe('32');
  });

  it('freezes the header row and reads right to left', () => {
    expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(sheet).toContain('rightToLeft="1"');
  });

  it('gives the header row its own style and the money columns a number format', () => {
    // C1 is the third header cell: nominal, a money column, but the header style wins.
    expect(sheet).toContain('<c r="A1" s="1"');
    const moneyCell = sheet.match(/<c r="C2" s="(\d+)"><v>500000<\/v><\/c>/);
    expect(moneyCell?.[1]).toBe('2');
    // A date column keeps the default style: only money is formatted.
    expect(sheet).toContain('<c r="B2" t="inlineStr">');
    expect(files['xl/styles.xml']).toContain('<numFmt numFmtId="164" formatCode="#,##0.00"/>');
    expect(files['xl/styles.xml']).toContain(
      '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>',
    );
    // Every cell style is centred, so every cell in the sheet is centred
    // whatever style it lands on - the three cellXfs are the only ones the
    // sheet uses, and a cell with no `s` attribute takes the first of them.
    const stylesPart = files['xl/styles.xml'] ?? '';
    expect(stylesPart.match(/horizontal="center"/g) ?? []).toHaveLength(3);
  });

  it('gives the header row the height its wrapped labels need', () => {
    // Several headers are wider than their columns; the header style wraps and
    // the row is tall enough for two lines, or the second line is cut off.
    expect(files['xl/styles.xml']).toContain('wrapText="1"');
    expect(sheet).toContain('<row r="1" ht="32" customHeight="1">');
    // The data rows keep the default height.
    expect(sheet).toMatch(/<row r="2">/);
  });

  it('declares the styles part in the package and in the workbook relationships', () => {
    expect(files['[Content_Types].xml']).toContain('/xl/styles.xml');
    expect(files['xl/_rels/workbook.xml.rels']).toContain('Target="styles.xml"');
  });

  it('keeps every row it was given', () => {
    const rows = [...sheet.matchAll(/<row r="(\d+)"[^>]*>/g)].map((match) => Number(match[1]));
    expect(rows).toEqual([1, 2]);
    expect(billsXlsx([row(), row({ id: '8' })]).byteLength).toBeGreaterThan(0);
  });
});
