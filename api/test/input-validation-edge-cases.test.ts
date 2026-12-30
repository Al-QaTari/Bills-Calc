import { describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import {
  assertAmountInput,
  assertTenorInput,
  assertYieldInput,
  maturityDate,
  round2,
  TENOR_CHOICES,
  YIELD_MAX,
} from '../src/money';
import { computeBill, readTaxRate } from '../src/handlers/ledger';

/**
 * The five input-validation edges the auditor raised on 30 December, each one
 * tested against the real function rather than argued about. Every case here failed
 * on the code before this batch; the comment on each says what it did.
 */
describe('the amount rule', () => {
  it('refuses a nominal that is a hair under 25,000 instead of rounding it in', () => {
    // Before: 24,999.999 * 100 rounded to 2,500,000 piasters - exactly the step -
    // so it was accepted and stored as 24,999.999, a nominal that is not a multiple
    // of anything.
    expect(() => assertAmountInput(24_999.999, 'القيمة الاسمية')).toThrow(/مضاعفات/);
    expect(() => assertAmountInput(24_999.994, 'القيمة الاسمية')).toThrow(/مضاعفات/);
    // The step itself, and the next one, still pass.
    expect(assertAmountInput(25_000, 'القيمة الاسمية')).toBe(25_000);
    expect(assertAmountInput(75_000, 'القيمة الاسمية')).toBe(75_000);
    // A nominal that is not a whole number of piasters is not money either.
    expect(() => assertAmountInput(25_000.004, 'القيمة الاسمية')).toThrow(/مضاعفات/);
  });
});

describe('round2', () => {
  it('answers a number for a magnitude JavaScript prints in exponent form', () => {
    // Before: `${1e-7}e2` is '1e-7e2', which is not a number, so round2 returned NaN
    // and every figure built on it became NaN.
    expect(round2(0.0000001)).toBe(0);
    expect(Number.isNaN(round2(0.0000001))).toBe(false);
    expect(Math.abs(round2(-0.0000001))).toBe(0);
    // Far outside anything this code prices, but still total.
    // Not exact at that magnitude, and it does not have to be: it is finite, which
    // NaN is not, and nothing here prices a billion billion.
    expect(Number.isFinite(round2(1e21))).toBe(true);
    // And the decimal cases the string shift was written for are unchanged.
    expect(round2(1.005)).toBe(1.01);
    expect(round2(-0.005)).toBe(-0.01);
    expect(round2(23046.145)).toBe(23046.15);
  });
});

describe('the tenor rule', () => {
  it('accepts only the four tenors the market publishes', () => {
    for (const tenor of TENOR_CHOICES) expect(assertTenorInput(tenor)).toBe(tenor);
    // Before: anything from 1 to 1000 after Math.trunc, so 100 was stored with a
    // maturity no auction calendar has.
    expect(() => assertTenorInput(100)).toThrow(/الأجل/);
    expect(() => assertTenorInput(0)).toThrow(/الأجل/);
    expect(() => assertTenorInput(1000)).toThrow(/الأجل/);
    // And 91.9 used to be truncated to 91 without a word.
    expect(() => assertTenorInput(91.9)).toThrow(/الأجل/);
    expect(() => assertTenorInput('91')).toThrow(/الأجل/);
  });

  it('does not judge a stored row by the request rule', () => {
    // The replay path calls computeBill with the row's own tenor. An imported bill
    // with a 100-day tenor must still replay, which is why the rule sits at the
    // request boundary and not inside computeBill.
    const stored = computeBill({
      faceValue: 25_000,
      yieldRate: 25,
      tenorDays: 100,
      taxRate: 20,
      issueDate: '2026-12-01',
    });
    expect(stored.tenorDays).toBe(100);
  });
});

describe('the date rule', () => {
  it('refuses a day that does not exist instead of rolling it into the next month', () => {
    // Before: '2026-02-30' passed the shape check, Date.UTC rolled it to 2 March,
    // and a 91-day bill's maturity came back as 2026-06-01.
    expect(maturityDate('2026-02-30', 91)).toBe('2026-06-01');
    expect(() =>
      computeBill({
        faceValue: 25_000,
        yieldRate: 25,
        tenorDays: 91,
        taxRate: 20,
        issueDate: '2026-02-30',
      }),
    ).toThrow(/تاريخ/);
    // A real leap day is still a date.
    expect(
      computeBill({
        faceValue: 25_000,
        yieldRate: 25,
        tenorDays: 91,
        taxRate: 20,
        issueDate: '2028-02-29',
      }).maturityDate,
    ).toBe('2028-05-30');
  });

  it('the database would have refused the same day, which is why this was a 500 and not a 400', async () => {
    const db = new PGlite();
    await db.exec(`create table t (d date)`);
    // The API computed a maturity for it, then the insert hit the date column and
    // the request ended as a storage error naming no field.
    await expect(db.query(`insert into t (d) values ($1::date)`, ['2026-02-30'])).rejects.toThrow(
      /date|timestamp/i,
    );
    await db.query(`insert into t (d) values ($1::date)`, ['2026-02-28']);
    await db.close();
  });
});

describe('the yield ceiling', () => {
  it('refuses a yield no treasury bill is offered at', () => {
    expect(assertYieldInput(25.13)).toBe(25.13);
    expect(assertYieldInput(YIELD_MAX)).toBe(YIELD_MAX);
    // Before: a minimum and nothing else, so a yield of a million percent made the
    // denominator swallow the nominal - the purchase price rounded to zero and the
    // profit and tax were computed on nothing.
    expect(() => assertYieldInput(1_000_000)).toThrow(/yieldRate/);
    expect(() => assertYieldInput(YIELD_MAX + 0.01)).toThrow(/yieldRate/);
    expect(() => assertYieldInput(0)).toThrow(/yieldRate/);
    expect(() => assertYieldInput(-5)).toThrow(/yieldRate/);
  });
});

describe('the withholding rate', () => {
  it('refuses a rate outside 0 to 100, and keeps a typed decimal', () => {
    // 20% is Egypt's rate on a treasury bill's return for an individual and the app
    // starts from it (constants.py:40); the field is there so he can type his own.
    expect(readTaxRate(20)).toBe(20);
    expect(readTaxRate(20.5)).toBe(20.5);
    expect(readTaxRate('20.5')).toBe(20.5);
    expect(readTaxRate(0)).toBe(0);
    // Before: readTaxRate returned Number(value) as it arrived, so all of these were
    // accepted - a negative rate raised the profit, a million multiplied the tax by
    // ten thousand, and 'abc' turned the whole bill into NaN.
    expect(() => readTaxRate(-5)).toThrow(/الضريبة/);
    expect(() => readTaxRate(1_000_000)).toThrow(/الضريبة/);
    expect(() => readTaxRate('abc')).toThrow(/الضريبة/);
    expect(() => readTaxRate(true)).toThrow(/الضريبة/);
    // And the empty field still says what it always said.
    expect(() => readTaxRate('')).toThrow(/الضريبة/);
  });
});
