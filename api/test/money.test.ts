import { describe, expect, it } from 'vitest';
import {
  custodyFee,
  daysBetween,
  maturityDate,
  primaryYield,
  purchaseFee,
  redemptionFee,
  round2,
  secondarySale,
} from '../src/money';

// Every reference value below is the Python calculator's own output
// (treasury_core/calculations.py at 100-digit Decimal precision, and the
// expected values in tests/test_calculations.py), compared to one piaster.

describe('primary yield, against the Python reference values', () => {
  it('matches the reference case to the cent', () => {
    const r = primaryYield({ faceValue: 100_000, yieldRate: 25, tenorDays: 364, taxRate: 20 });
    expect(r.purchasePrice).toBeCloseTo(80043.8596, 2);
    expect(r.grossReturn).toBeCloseTo(19956.1404, 2);
    expect(r.taxAmount).toBeCloseTo(3991.2281, 2);
    expect(r.netReturn).toBeCloseTo(15964.9123, 2);
    expect(r.totalPayout).toBe(100_000);
  });

  it('matches the three edge cases in test_edge_cases', () => {
    const tiny = primaryYield({ faceValue: 1, yieldRate: 0.1, tenorDays: 1, taxRate: 0 });
    expect(tiny.purchasePrice).toBeCloseTo(0.999997, 5);
    expect(tiny.netReturn).toBeCloseTo(0.000003, 5);

    const big = primaryYield({ faceValue: 1_000_000, yieldRate: 30, tenorDays: 365, taxRate: 25 });
    expect(big.purchasePrice).toBeCloseTo(769230.7692, 2);
    expect(big.netReturn).toBeCloseTo(173076.9231, 2);

    const mid = primaryYield({ faceValue: 5000, yieldRate: 15, tenorDays: 91, taxRate: 10 });
    expect(mid.purchasePrice).toBeCloseTo(4819.7544, 2);
    expect(mid.netReturn).toBeCloseTo(162.221, 2);
  });

  it('stays internally consistent', () => {
    const r = primaryYield({ faceValue: 500_000, yieldRate: 25.13, tenorDays: 91, taxRate: 20 });
    expect(r.purchasePrice + r.grossReturn).toBeCloseTo(500_000, 6);
    expect(r.netReturn).toBeCloseTo(r.grossReturn - r.taxAmount, 6);
    expect(r.purchasePrice).toBeCloseTo(470520.5349, 2);
    expect(r.netReturn).toBeCloseTo(23583.5721, 2);
  });

  it('refuses nonsense instead of computing it', () => {
    expect(() => primaryYield({ faceValue: 0, yieldRate: 25, tenorDays: 91, taxRate: 20 })).toThrow();
    expect(() => primaryYield({ faceValue: 1000, yieldRate: 0, tenorDays: 91, taxRate: 20 })).toThrow();
    expect(() => primaryYield({ faceValue: 1000, yieldRate: 25, tenorDays: 0, taxRate: 20 })).toThrow();
    expect(() => primaryYield({ faceValue: 1000, yieldRate: 25, tenorDays: 91, taxRate: 101 })).toThrow();
    expect(() => primaryYield({ faceValue: Number.NaN, yieldRate: 25, tenorDays: 91, taxRate: 20 })).toThrow();
  });
});

describe('secondary sale, against the Python reference values', () => {
  it('matches the reference case', () => {
    const r = secondarySale({
      faceValue: 100_000,
      originalYield: 20,
      originalTenorDays: 182,
      holdingDays: 60,
      secondaryYield: 22,
      taxRate: 20,
    });
    expect(r.originalPurchasePrice).toBeCloseTo(90931.7389, 2);
    expect(r.salePrice).toBeCloseTo(93150.2654, 2);
    expect(r.grossProfit).toBeCloseTo(2218.5265, 2);
    expect(r.taxAmount).toBeCloseTo(443.7053, 2);
    expect(r.netProfit).toBeCloseTo(1774.8212, 2);
  });

  it('never charges tax on a loss', () => {
    const r = secondarySale({
      faceValue: 100_000,
      originalYield: 20,
      originalTenorDays: 182,
      holdingDays: 60,
      secondaryYield: 60,
      taxRate: 20,
    });
    expect(r.grossProfit).toBeLessThan(0);
    expect(r.taxAmount).toBe(0);
    expect(r.netProfit).toBeCloseTo(r.grossProfit, 6);
  });

  it('refuses a holding period that is not shorter than the tenor', () => {
    expect(() =>
      secondarySale({
        faceValue: 100_000,
        originalYield: 20,
        originalTenorDays: 182,
        holdingDays: 182,
        secondaryYield: 22,
        taxRate: 20,
      }),
    ).toThrow();
  });
});

describe('fees, against ledger.py', () => {
  it('caps the purchase and redemption fees at 1000', () => {
    expect(purchaseFee(500_000)).toBe(12.5);
    expect(redemptionFee(500_000)).toBe(500);
    expect(purchaseFee(1_200_000)).toBe(30);
    expect(redemptionFee(1_200_000)).toBe(1000);
  });

  it('prorates custody by days held', () => {
    expect(custodyFee(500_000, 91)).toBe(24.93);
    expect(custodyFee(1_200_000, 364)).toBe(239.34);
  });
});

describe('dates', () => {
  it('adds the tenor to the issue date', () => {
    expect(maturityDate('2026-12-10', 91)).toBe('2027-03-11');
    expect(maturityDate('2026-12-10', 364)).toBe('2027-12-09');
  });

  it('counts whole days between Cairo dates', () => {
    expect(daysBetween('2026-12-10', '2026-12-21')).toBe(11);
    expect(daysBetween('2026-12-21', '2026-12-10')).toBe(-11);
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
  });

  it('rounds money to piasters', () => {
    expect(round2(470520.5349)).toBe(470520.53);
    expect(round2(0.005)).toBe(0.01);
    expect(round2(-0.005)).toBe(-0.01);
  });
});

describe('ح٠٨: the nominal has a ceiling', () => {
  it('refuses a nominal above ten million', () => {
    expect(() => primaryYield({ faceValue: 10_000_001, yieldRate: 25, tenorDays: 91, taxRate: 20 })).toThrow();
    expect(primaryYield({ faceValue: 10_000_000, yieldRate: 25, tenorDays: 91, taxRate: 20 }).purchasePrice).toBeGreaterThan(0);
  });
});
