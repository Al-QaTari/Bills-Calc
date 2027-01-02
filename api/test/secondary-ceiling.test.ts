import { describe, expect, it } from 'vitest';
import { secondarySale, SECONDARY_YIELD_MAX, DEFAULT_SALE_FEE_SETTINGS } from '../src/money';

/** One ceiling per quantity across both products: the secondary yield stops at
 * 50% like the primary calculator, and the tax at 100%. */
const base = {
  faceValue: 500000,
  originalYield: 25.13,
  originalTenorDays: 364,
  holdingDays: 91,
  secondaryYield: 24,
  taxRate: 20,
};

describe('the secondary calculator ceilings', () => {
  it('accepts a secondary yield at the ceiling', () => {
    // At 50% the sale is priced at a loss, which is the arithmetic's business;
    // what matters here is that the ceiling itself is not refused.
    const result = secondarySale({ ...base, secondaryYield: SECONDARY_YIELD_MAX }, DEFAULT_SALE_FEE_SETTINGS);
    expect(Number.isFinite(result.netProfit)).toBe(true);
  });

  it('refuses one past the ceiling, in Arabic, naming the field', () => {
    expect(() => secondarySale({ ...base, secondaryYield: 50.001 }, DEFAULT_SALE_FEE_SETTINGS)).toThrowError(
      /معدل العائد الثانوي/,
    );
  });

  it('refuses a tax rate past 100', () => {
    expect(() => secondarySale({ ...base, taxRate: 100.1 }, DEFAULT_SALE_FEE_SETTINGS)).toThrow();
  });
});
