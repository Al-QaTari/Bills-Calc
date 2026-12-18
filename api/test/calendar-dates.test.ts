import { describe, expect, it } from 'vitest';
import { daysBetweenDates } from '../src/format';

/**
 * A date has to exist on the calendar, not just match the shape.
 *
 * `isoDateParts` checked `\d{4}-\d{2}-\d{2}` and then handed the numbers to
 * `Date.UTC`, which rolls impossible dates forward: 30 February becomes 2 March.
 * So `daysBetweenDates('2026-02-30', '2026-03-02')` answered 0 - a day count that
 * is quietly wrong, on a screen that shows a customer how many days are left.
 */
describe('calendar dates', () => {
  it('counts whole days between two real dates', () => {
    expect(daysBetweenDates('2026-12-11', '2026-12-20')).toBe(9);
    expect(daysBetweenDates('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetweenDates('2026-12-20', '2026-12-11')).toBe(-9);
  });

  it('accepts the leap day in a leap year', () => {
    expect(daysBetweenDates('2024-02-29', '2024-03-01')).toBe(1);
  });

  it('refuses a day the month does not have, instead of rolling it over', () => {
    // Before the fix these all answered a number: 30 February was read as 2 March.
    expect(daysBetweenDates('2026-02-30', '2026-03-02')).toBeNull();
    expect(daysBetweenDates('2026-04-31', '2026-05-01')).toBeNull();
    expect(daysBetweenDates('2026-02-29', '2026-03-01')).toBeNull();
    expect(daysBetweenDates('2026-06-31', '2026-07-31')).toBeNull();
  });

  it('refuses a month that does not exist', () => {
    expect(daysBetweenDates('2026-13-01', '2026-12-01')).toBeNull();
    expect(daysBetweenDates('2026-00-10', '2026-01-10')).toBeNull();
  });

  it('refuses an impossible date on either side', () => {
    expect(daysBetweenDates('2026-12-11', '2026-02-30')).toBeNull();
    expect(daysBetweenDates('2026-12-11', 'not a date')).toBeNull();
    expect(daysBetweenDates('', '2026-12-11')).toBeNull();
  });

  it('still reads a timestamp that starts with a date', () => {
    // paid_until arrives as a date, but the same helper is handed instants; the
    // leading date is what counts and the rest is ignored, as before.
    expect(daysBetweenDates('2026-12-11T09:00:00Z', '2026-12-20T23:59:00Z')).toBe(9);
  });
});
