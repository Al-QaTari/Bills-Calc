import { describe, expect, it } from 'vitest';
import { daysBetweenDates, daysLeft, hoursLeft } from '../src/format';
import { ISO_TIMESTAMP_SQL, cairoClock, dmy, groupThousands } from '../src/format';

describe('numbers the app renders verbatim', () => {
  it('groups thousands the way the design does', () => {
    expect(groupThousands(500000)).toBe('500,000');
    expect(groupThousands(1200000)).toBe('1,200,000');
    expect(groupThousands(999)).toBe('999');
    expect(groupThousands(0)).toBe('0');
    expect(groupThousands(750000.4)).toBe('750,000');
  });

  it('writes dates as DD/MM/YYYY', () => {
    expect(dmy('2026-12-11')).toBe('11/12/2026');
    expect(dmy('2027-03-01')).toBe('01/03/2027');
    expect(dmy('not a date')).toBe('not a date');
  });
});

describe('the Cairo clock', () => {
  it('reads a UTC timestamp on Cairo time, 12-hour', () => {
    // 19:12 UTC is 21:12 in Cairo in winter (UTC+2).
    expect(cairoClock('2026-12-10T19:12:00Z')).toBe('9:12 م');
    // 07:05 UTC is 09:05 in Cairo.
    expect(cairoClock('2026-12-10T07:05:00Z')).toBe('9:05 ص');
    // Midnight UTC is 02:00 in Cairo.
    expect(cairoClock('2026-12-10T00:00:00Z')).toBe('2:00 ص');
  });

  it('returns nothing rather than throwing on junk', () => {
    expect(cairoClock('nonsense')).toBe('');
  });
});

describe('timestamps on the wire', () => {
  it('formats Postgres timestamps as ISO, which is what the client parses', () => {
    expect(ISO_TIMESTAMP_SQL('created_at')).toBe(
      `to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
    );
  });
});

describe('days left', () => {
  const NOW = new Date('2026-12-11T12:00:00Z');

  it('counts calendar dates, not hours', () => {
    expect(daysBetweenDates('2026-12-11', '2026-12-20')).toBe(9);
    expect(daysBetweenDates('2026-12-11', '2026-12-11')).toBe(0);
    expect(daysBetweenDates('2026-12-20', '2026-12-11')).toBe(-9);
    // Across a month boundary and a year boundary.
    expect(daysBetweenDates('2026-12-31', '2027-01-01')).toBe(1);
    expect(daysBetweenDates('2026-02-27', '2026-03-01')).toBe(2);
    expect(daysBetweenDates('not-a-date', '2026-12-20')).toBeNull();
  });

  it('rounds a partial day up, because a code that works for an hour has a day left', () => {
    expect(daysLeft('2026-12-12T11:00:00Z', NOW)).toBe(1);
    expect(daysLeft('2026-12-12T13:00:00Z', NOW)).toBe(2);
    expect(daysLeft('2026-12-11T12:00:00Z', NOW)).toBe(0);
    expect(daysLeft('2026-12-10T12:00:00Z', NOW)).toBe(-1);
    expect(daysLeft(null, NOW)).toBeNull();
    expect(daysLeft('rubbish', NOW)).toBeNull();
  });

  it('reports hours for the last stretch', () => {
    expect(hoursLeft('2026-12-11T18:00:00Z', NOW)).toBe(6);
    expect(hoursLeft('2026-12-11T18:30:00Z', NOW)).toBe(7);
    expect(hoursLeft(null, NOW)).toBeNull();
  });
});

import { arabicCount } from '../src/format';
describe('count strings', () => {
  it('counts are Arabic-Indic while amounts and dates stay Latin', () => {
    expect(arabicCount(3)).toBe('٣');
    expect(arabicCount(120)).toBe('١٢٠');
    expect(groupThousands(1250000)).toBe('1,250,000');
    expect(dmy('2026-12-11')).toBe('11/12/2026');
  });
});
