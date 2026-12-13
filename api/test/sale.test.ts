import { describe, expect, it } from 'vitest';
import { assertSaleAmounts } from '../src/handlers/ledger';

/**
 * ح٠٥: a sale is money. The client refuses to offer the button until a price
 * and a net above zero are typed; the server refuses the same values even if
 * something else sends them.
 */
describe('what counts as a recorded sale', () => {
  it('refuses a price of zero', () => {
    expect(() => assertSaleAmounts({ price: 0, net: 0, tax: 0 })).toThrow(/أكبر من صفر/);
  });

  it('refuses a negative net', () => {
    expect(() => assertSaleAmounts({ price: 500000, net: -1, tax: 0 })).toThrow(/أكبر من صفر/);
  });

  it('refuses a net that is not the price minus its tax', () => {
    expect(() => assertSaleAmounts({ price: 500000, net: 490000, tax: 2000 })).toThrow(/لا يساوي/);
  });

  it('accepts a net within a piaster of the price minus the tax', () => {
    expect(() => assertSaleAmounts({ price: 500000, net: 498000, tax: 2000 })).not.toThrow();
    expect(() => assertSaleAmounts({ price: 500000.4, net: 498000.4, tax: 2000 })).not.toThrow();
  });

  it('checks only the amounts it was given', () => {
    expect(() => assertSaleAmounts({ price: 500000, net: null })).not.toThrow();
    expect(() => assertSaleAmounts({ price: null, net: 498000 })).not.toThrow();
  });
});
