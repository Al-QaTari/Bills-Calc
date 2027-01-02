import { describe, expect, it } from 'vitest';
import { MATURITY_TOLERANCE_DAYS, maturityProblem } from '../src/money';

describe('the maturity has to be issue + tenor, within the known fold', () => {
  const issue = '2026-01-08';

  it('accepts an exact maturity', () => {
    expect(maturityProblem(issue, 364, '2027-01-07')).toBeNull();
  });

  it('accepts the fold the product already makes', () => {
    // 357 and 336 are shown as 364: seven and twenty-eight days apart.
    expect(maturityProblem(issue, 364, '2026-12-31')).toBeNull();
    expect(maturityProblem(issue, 364, '2026-12-10')).toBeNull();
  });

  it('refuses a real contradiction and says what it expected', () => {
    const problem = maturityProblem(issue, 364, '2026-02-07');
    expect(problem).not.toBeNull();
    expect(problem).toContain('2027-01-07');
    expect(problem).toContain('364');
  });

  it('keeps the threshold far from both ends', () => {
    expect(MATURITY_TOLERANCE_DAYS).toBeGreaterThanOrEqual(28);
    expect(MATURITY_TOLERANCE_DAYS).toBeLessThan(100);
  });
});
