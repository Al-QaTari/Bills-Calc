import { describe, expect, it } from 'vitest';
import {
  assertAmountInput,
  custodyFee,
  daysBetween,
  maturityDate,
  primaryYield,
  purchaseFee,
  redemptionFee,
  round2,
  saleFee,
  saleNetOf,
  saleProfit,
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
    // The fees a sale carries: 2.50 of sale commission (0.0025% of 100,000,
    // NBE's bill line), 3.29 of custody for the 60 days held, and the 2.50 the
    // bill cost to buy - which the card now takes off too, so its figure is the
    // bill's profit and not only the sale's (F-06).
    expect(r.saleFee).toBeCloseTo(2.5, 2);
    expect(r.custodyFee).toBeCloseTo(3.29, 2);
    // Was 1,746.53 before the purchase fee came off; the fee then was the
    // ten-times rate, so the figure moves up by 45 with the correction.
    expect(r.netProfit).toBeCloseTo(1766.5312, 2);
  });

  it('never charges tax on a loss', () => {
    const r = secondarySale({
      faceValue: 100_000,
      originalYield: 20,
      originalTenorDays: 182,
      holdingDays: 60,
      // 45% is under this screen's 50% ceiling and still above the 20% the bill
      // was bought at, so the sale is a loss: the case the test is about.
      secondaryYield: 45,
      taxRate: 20,
    });
    expect(r.grossProfit).toBeLessThan(0);
    expect(r.taxAmount).toBe(0);
    // No tax on a loss, but the fees are still charged, the purchase fee included.
    expect(r.netProfit).toBeCloseTo(
      r.grossProfit - r.saleFee - r.custodyFee - purchaseFee(100_000),
      2,
    );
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

// Mohamed's own worked example, from the 12-minute video he recorded on
// 2026-12-19 (12:37, the secondary-market section). He walks it out loud:
// 100,000 face, 91-day tenor, 25.24% purchase yield, sold after 40 days at the
// same 25.24%, tax 20%. His rounded figures are 94,079 at purchase, 96,593 at
// sale, 2,514 gross, 503 tax, 2,011 net, and 96,090 received. The point of the
// example is that the tax on the realised gain equals the difference between
// the tax on the full term and the buyer's tax on the days he takes - which is
// exactly what this function computes, so the two descriptions agree.
describe("Mohamed's video example, secondary sale", () => {
  const r = secondarySale({
    faceValue: 100_000,
    originalYield: 25.24,
    originalTenorDays: 91,
    holdingDays: 40,
    secondaryYield: 25.24,
    taxRate: 20,
  });

  it('deducts what the video says at purchase', () => {
    // 1 / (1 + (91/365) x 0.2524) = 0.94080, which he rounded to 0.94079.
    expect(r.originalPurchasePrice).toBeCloseTo(94_079.83, 2);
  });

  it('sells for what the video says', () => {
    // The buyer takes the remaining 51 days: 1 / (1 + (51/365) x 0.2524).
    expect(r.salePrice).toBeCloseTo(96_593.45, 2);
  });

  it('leaves the same gross and tax as the video, then takes the fees', () => {
    expect(r.grossProfit).toBeCloseTo(2_513.63, 2);
    expect(r.taxAmount).toBeCloseTo(502.73, 2);
    // The two fees: 2.50 of sale commission (0.0025% of 100,000, the bank's
    // single buy/sell line for bills) and 2.19 of custody for the 40 days held.
    expect(r.saleFee).toBeCloseTo(2.5, 2);
    expect(r.custodyFee).toBeCloseTo(2.19, 2);
    // His 2,011 was before fees; after tax and the three fees - commission,
    // custody, and the 2.50 the bill cost to buy - it is 2,003.71. It was
    // 1,983.71 while the card left the purchase fee out, and 1,958.71 while the
    // purchase fee was ten times too high. 96,086.04 is what lands in the
    // account either way: that figure is the sale's cash, not the profit.
    expect(r.netProfit).toBeCloseTo(2_003.71, 2);
    expect(r.salePrice - r.taxAmount - r.saleFee - r.custodyFee).toBeCloseTo(96_086.04, 2);
  });

  it('is the same rule as the full-term tax minus the buyer tax', () => {
    // The full term: 100,000 - 94,079.83 = 5,920.17 of yield, taxed at 20%.
    const fullTermTax = (100_000 - r.originalPurchasePrice) * 0.2;
    // The buyer's 51 days: 100,000 - 96,593.45 of yield, taxed at 20%.
    const buyerTax = (100_000 - r.salePrice) * 0.2;
    expect(fullTermTax - buyerTax).toBeCloseTo(r.taxAmount, 6);
  });
});

describe('the secondary yields are bounded like the primary ones', () => {
  const base = {
    faceValue: 100_000,
    originalYield: 25,
    originalTenorDays: 364,
    holdingDays: 90,
    secondaryYield: 23,
    taxRate: 20,
  };

  // Before this, both yields on this screen were only checked for being positive:
  // 10,000% priced a bill at nothing and the card printed the loss as a figure.
  it('refuses an original yield past the ceiling', () => {
    expect(secondarySale({ ...base, originalYield: 99 })).toBeTruthy();
    expect(() => secondarySale({ ...base, originalYield: 100.01 })).toThrow();
    expect(() => secondarySale({ ...base, originalYield: 10_000 })).toThrow();
  });

  it('refuses a secondary yield past the ceiling', () => {
    // The ceiling on this screen is 50%, the same as the primary calculator's,
    // not the 100% it shared with it before: 99% priced a sale nobody is
    // offered and the card printed the result as a profit.
    expect(secondarySale({ ...base, secondaryYield: 50 })).toBeTruthy();
    expect(() => secondarySale({ ...base, secondaryYield: 50.01 })).toThrow();
    expect(() => secondarySale({ ...base, secondaryYield: 10_000 })).toThrow();
  });

  it('carries the purchase fee inside feesTotal, so the figures reconcile', () => {
    const r = secondarySale(base);
    // 100,000 x 0.000025 = 2.5.
    expect(r.purchaseFee).toBe(2.5);
    expect(r.feesTotal).toBeCloseTo(r.saleFee + r.custodyFee + r.purchaseFee, 6);
    // netProfit is one subtraction rounded once to the piastre now (the same
    // call the wallet makes), so it agrees with the parts to two decimals, not
    // to the last bit of a double.
    expect(r.netProfit).toBeCloseTo(r.grossProfit - r.taxAmount - r.feesTotal, 2);
  });
});

describe('the secondary sale fees', () => {
  const base = {
    faceValue: 100_000,
    originalYield: 25,
    originalTenorDays: 364,
    holdingDays: 90,
    secondaryYield: 23,
    taxRate: 20,
  };

  it('charges 0.0025% of face as the sale commission', () => {
    // 1,000,000 x 0.000025 = 25, inside the ceiling.
    expect(saleFee(1_000_000)).toBeCloseTo(25, 2);
  });

  it('has no floor, so a small bill is charged its own rate', () => {
    // 50,000 x 0.000025 = 1.25, and there is no minimum to lift it.
    expect(saleFee(50_000)).toBe(1.25);
    expect(secondarySale({ ...base, faceValue: 50_000 }).saleFee).toBe(1.25);
  });

  it('caps the sale commission at 1000 from 40,000,000 up, and not below', () => {
    // The same ceiling as the purchase fee, on the same 0.0025%.
    expect(saleFee(40_000_000)).toBe(1000);
    expect(saleFee(39_999_750)).toBe(999.99);
  });

  it('never charges more than 1,000 of sale commission', () => {
    // 50,000,000 x 0.000025 = 1,250, so the ceiling applies. Checked on the fee
    // itself: a bill that size is above the face-value limit the calculator
    // accepts, which is a separate rule and stays where it is.
    expect(saleFee(50_000_000)).toBe(1000);
  });

  it('charges custody on the days held, not the whole tenor', () => {
    const r = secondarySale(base);
    expect(r.custodyFee).toBeCloseTo((100_000 * 0.0002 * 90) / 365, 2);
  });

  it('takes the commission, its floor and ceiling, and the custody rate from the settings', () => {
    // The same sale priced with his own settings row instead of the constants:
    // 0.1% of 100,000 is 100, and the 200 floor wins; custody at 0.1% a year.
    const custom = secondarySale(
      { ...base, faceValue: 100_000, holdingDays: 40 },
      { saleRate: 0.001, saleMin: 200, saleMax: 500, custodyAnnualRate: 0.001 },
    );
    expect(custom.saleFee).toBe(200);
    expect(custom.custodyFee).toBeCloseTo((100_000 * 0.001 * 40) / 365, 2);

    // 1% of 100,000 is 1,000, and the 500 ceiling wins.
    const capped = secondarySale(
      { ...base, faceValue: 100_000, holdingDays: 40 },
      { saleRate: 0.01, saleMin: 200, saleMax: 500, custodyAnnualRate: 0.001 },
    );
    expect(capped.saleFee).toBe(500);
  });

  it("agrees with the wallet's figure for the same bill (F-06)", () => {
    // The card and the wallet are the same question asked in two places, and they
    // sat a purchase fee apart: the card measured the profit from the price paid
    // and the wallet from what the bill cost. His example - 500,000 nominal, and
    // its purchase fee - is the case below, and the two now land on one number.
    const input = {
      faceValue: 500_000,
      originalYield: 25.13,
      originalTenorDays: 364,
      holdingDays: 90,
      secondaryYield: 24.5,
      taxRate: 20,
    };
    const card = secondarySale(input);
    const wallet = saleProfit({
      saleNet: saleNetOf(card.salePrice, card.taxAmount),
      purchasePrice: card.originalPurchasePrice,
      purchaseFee: purchaseFee(input.faceValue),
      custodyFee: card.custodyFee,
      saleFee: card.saleFee,
    });
    // Not "a piaster at most": the card now calls the wallet's own function with
    // the same parts, so the two are one number and not two that happen to be
    // close. This was a tolerance of 0.01 until the card's profit stopped being
    // a different subtraction.
    expect(card.netProfit).toBe(wallet);
    // And the purchase fee is in the card's own fee total, so the two lines on the
    // card add up to the headline.
    expect(card.feesTotal).toBeCloseTo(card.saleFee + card.custodyFee + 12.5, 2);
  });

  it('charges no redemption fee on a sale', () => {
    const r = secondarySale(base);
    // A redemption fee is not taken (it would be 500 lower at this face value),
    // and the purchase fee is - it is what the bill cost, not a fee of the sale.
    expect(r.feesTotal).toBeCloseTo(
      r.saleFee + r.custodyFee + purchaseFee(base.faceValue),
      6,
    );
    expect(r.netProfit).toBeCloseTo(
      r.grossProfit - r.taxAmount - r.saleFee - r.custodyFee - purchaseFee(base.faceValue),
      2,
    );
  });
});

describe('fees, against ledger.py', () => {
  it('charges 2.5 per 100,000 of face as the purchase fee', () => {
    // 0.0025% of the nominal: 500,000 x 0.000025 = 12.5.
    expect(purchaseFee(500_000)).toBe(12.5);
    expect(purchaseFee(1_200_000)).toBe(30);
  });

  it('caps the purchase fee at 1000 from 40,000,000 up, and not a piastre below', () => {
    // 40,000,000 x 0.000025 = 1,000 exactly: the ceiling is reached there.
    expect(purchaseFee(40_000_000)).toBe(1000);
    expect(purchaseFee(39_999_750)).toBe(999.99);
    expect(purchaseFee(5_300_000)).toBe(132.5);
    expect(purchaseFee(100_000_000)).toBe(1000);
  });

  it('caps the redemption fee at 1000, unchanged', () => {
    expect(redemptionFee(500_000)).toBe(500);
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
    // البند 9: نفس القيم اللي tests/test_ledger.py بيثبتها في بايثون
    expect(round2(2.675)).toBe(2.68);
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-1.005)).toBe(-1.01);
    expect(round2(0.125)).toBe(0.13);
    expect(round2(1000.005)).toBe(1000.01);
    expect(round2(-0.005)).toBe(-0.01);
  });
});

describe('ح٠٨ and row 22: one sanity ceiling, no artificial one', () => {
  it('prices a hundred million, and refuses only nonsense', () => {
    // His decision, 22 December: the old 10,000,000 ceiling blocked a real
    // calculation. It is gone; a billion is the only bound, and it is a sanity one.
    expect(primaryYield({ faceValue: 100_000_000, yieldRate: 25, tenorDays: 91, taxRate: 20 }).purchasePrice).toBeGreaterThan(0);
    expect(primaryYield({ faceValue: 1_000_000_000, yieldRate: 25, tenorDays: 91, taxRate: 20 }).purchasePrice).toBeGreaterThan(0);
    expect(() => primaryYield({ faceValue: 1_000_000_001, yieldRate: 25, tenorDays: 91, taxRate: 20 })).toThrow();
  });

  it('requires a typed amount to sit on the 25,000 step', () => {
    expect(assertAmountInput(25_000, 'المبلغ')).toBe(25_000);
    expect(assertAmountInput(100_000_000, 'المبلغ')).toBe(100_000_000);
    expect(() => assertAmountInput(30_000, 'المبلغ')).toThrow();
    expect(() => assertAmountInput(0, 'المبلغ')).toThrow();
    expect(() => assertAmountInput(-25_000, 'المبلغ')).toThrow();
    expect(() => assertAmountInput(1_000_025_000, 'المبلغ')).toThrow();
  });
});
