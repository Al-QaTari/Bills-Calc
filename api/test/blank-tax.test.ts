import { describe, expect, it } from 'vitest';
import { readTaxRate } from '../src/handlers/ledger';

/**
 * Item 4: a blank tax field was stored as a 0% bill.
 *
 * `Number("")` is 0 and 0 is a valid rate, so the row said the bank had charged
 * no tax and the profit came out whole. A blank means "not entered", which is
 * not an instruction to charge nothing; an explicit 0 still is.
 */
describe('the tax rate a bill is priced with', () => {
  it('refuses a blank field instead of reading it as zero', () => {
    for (const blank of ['', '   ', null, undefined]) {
      expect(() => readTaxRate(blank)).toThrowError(/نسبة الضريبة/);
      try {
        readTaxRate(blank);
      } catch (error) {
        expect((error as { status?: number }).status).toBe(400);
        expect((error as { code?: string }).code).toBe('tax_rate_required');
      }
    }
  });

  it('accepts an explicit zero and an ordinary rate', () => {
    expect(readTaxRate(0)).toBe(0);
    expect(readTaxRate('0')).toBe(0);
    expect(readTaxRate(20)).toBe(20);
    expect(readTaxRate(20.5)).toBe(20.5);
    expect(readTaxRate('20.5')).toBe(20.5);
  });
});
