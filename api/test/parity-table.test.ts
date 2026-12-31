import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { round2, saleProfit, saleNetOf } from '../src/money';

/**
 * The table that says the app and the server break money ties the same way.
 *
 * The app used to round with `(x * 100).roundToDouble() / 100`, which is a
 * binary multiply: 1.005 * 100 is 100.49999999999, so a value sitting exactly on
 * half a piastre rounded down there and up here. Every row below is computed
 * here, written to JSON, and recomputed by the app's own test against the same
 * file. Any row that disagrees is a failure, not a tolerance.
 */
interface BillCase {
  kind: 'bill';
  faceValue: number;
  tenor: number;
  originalYield: number;
  holdingDays: number;
  secondaryYield: number;
  taxRate: number;
  tag: string;
}
interface BoundaryCase {
  kind: 'boundary';
  rawValue: number;
  tag: string;
}
type Case = BillCase | BoundaryCase;

// Strings all the way: this project compiles against the Worker types as well as
// Node's, and the two disagree about what a URL is, so both a URL argument to
// readFileSync and `new URL(...)` into fileURLToPath fail to typecheck here.
const casesPath = join(
  dirname(fileURLToPath(import.meta.url)),
  'parity-cases.json',
);
const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as Case[];

const DAYS_IN_YEAR = 365;
const SALE_RATE = 0.0005;
const SALE_MIN = 50;
const SALE_MAX = 1000;
const CUSTODY_RATE = 0.0002;
const PURCHASE_RATE = 0.00025;
const PURCHASE_CAP = 1000;

function billRow(c: BillCase) {
  const remaining = c.tenor - c.holdingDays;
  const rawPurchasePrice =
    c.faceValue / (1 + ((c.originalYield / 100) * c.tenor) / DAYS_IN_YEAR);
  const rawSalePrice =
    c.faceValue / (1 + ((c.secondaryYield / 100) * remaining) / DAYS_IN_YEAR);
  const grossProfit = rawSalePrice - rawPurchasePrice;
  const rawTaxAmount = Math.max((grossProfit * c.taxRate) / 100, 0);
  const rawSaleFee = Math.min(Math.max(c.faceValue * SALE_RATE, SALE_MIN), SALE_MAX);
  const rawCustodyFee = (c.faceValue * CUSTODY_RATE * c.holdingDays) / DAYS_IN_YEAR;
  const rawPurchaseFee = Math.min(c.faceValue * PURCHASE_RATE, PURCHASE_CAP);

  const purchasePrice = round2(rawPurchasePrice);
  const salePrice = round2(rawSalePrice);
  const taxAmount = round2(rawTaxAmount);
  const saleFee = round2(rawSaleFee);
  const custodyFee = round2(rawCustodyFee);
  const purchaseFee = round2(rawPurchaseFee);
  const saleNet = saleNetOf(salePrice, taxAmount);
  const cashReceived = round2(salePrice - taxAmount - saleFee - custodyFee);
  const netProfit = saleProfit({
    saleNet,
    purchasePrice,
    purchaseFee,
    custodyFee,
    saleFee,
  });
  return {
    tag: c.tag,
    inputs: c,
    raw: {
      purchasePrice: rawPurchasePrice,
      salePrice: rawSalePrice,
      taxAmount: rawTaxAmount,
      saleFee: rawSaleFee,
      custodyFee: rawCustodyFee,
      purchaseFee: rawPurchaseFee,
    },
    rounded: {
      purchasePrice,
      salePrice,
      taxAmount,
      saleFee,
      custodyFee,
      purchaseFee,
      saleNet,
      cashReceived,
      netProfit,
    },
  };
}

function boundaryRow(c: BoundaryCase) {
  return { tag: c.tag, inputs: c, raw: { value: c.rawValue }, rounded: { value: round2(c.rawValue) } };
}

const table = cases.map((c) => (c.kind === 'bill' ? billRow(c) : boundaryRow(c)));

describe('the parity table', () => {
  it('has at least fifty rows, and every one is either a bill or a boundary', () => {
    expect(cases.length).toBeGreaterThanOrEqual(50);
    expect(table.length).toBe(cases.length);
    expect(cases.filter((c) => c.kind === 'bill').length).toBeGreaterThanOrEqual(30);
    expect(cases.filter((c) => c.kind === 'boundary').length).toBeGreaterThanOrEqual(10);
  });

  it('writes the table the app test reads', () => {
    writeFileSync('/tmp/parity_expected.json', JSON.stringify(table, null, 1));
    expect(table.length).toBeGreaterThanOrEqual(50);
  });
});
