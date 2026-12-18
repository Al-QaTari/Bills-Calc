import { describe, expect, it } from 'vitest';
import { buildMarket, cairoToday, nextAuctionDate, parseSessionDate } from '../src/market';

describe('next auction date', () => {
  it('moves to Sunday from a Friday', () => {
    expect(nextAuctionDate('2026-12-11')).toBe('2026-12-13');
  });

  it('stays on today when today is an auction day', () => {
    expect(nextAuctionDate('2026-12-10')).toBe('2026-12-10'); // Thursday
    expect(nextAuctionDate('2026-12-13')).toBe('2026-12-13'); // Sunday
  });

  it('picks Thursday from a Monday', () => {
    expect(nextAuctionDate('2026-12-14')).toBe('2026-12-17');
  });

  it('picks Sunday from a Saturday', () => {
    expect(nextAuctionDate('2026-12-12')).toBe('2026-12-13');
  });

  it('reads today on the Cairo calendar', () => {
    // 22:30 UTC on 11 Dec is already 00:30 on 12 Dec in Cairo (UTC+2).
    expect(cairoToday(new Date('2026-12-11T22:30:00Z'))).toBe('2026-12-12');
    expect(cairoToday(new Date('2026-12-11T09:00:00Z'))).toBe('2026-12-11');
  });

  it('moves past a session that is already recorded, whatever the hour', () => {
    // The reported defect. Thursday 17 Dec, the 17th already fetched and stored:
    // the card read 17/12 all afternoon because the rule only ever asked what day
    // it was. Recording is the trigger, so it reads Sunday 20 the moment the row
    // exists - no waiting for midnight.
    expect(nextAuctionDate('2026-12-17', '2026-12-17')).toBe('2026-12-20');
    // The same on the other auction weekday: Sunday 13 recorded on Sunday 13.
    expect(nextAuctionDate('2026-12-13', '2026-12-13')).toBe('2026-12-17');
  });

  it('stays on today when today is an auction day and nothing is recorded for it', () => {
    expect(nextAuctionDate('2026-12-17', null)).toBe('2026-12-17');
    // An older recorded session does not push today's card forward either.
    expect(nextAuctionDate('2026-12-17', '2026-12-13')).toBe('2026-12-17');
    expect(nextAuctionDate('2026-12-13')).toBe('2026-12-13');
  });

  it('moves to Sunday from a Friday or a Saturday', () => {
    expect(nextAuctionDate('2026-12-18')).toBe('2026-12-20');
    expect(nextAuctionDate('2026-12-19')).toBe('2026-12-20');
  });

  it('advances on the day after a recorded session', () => {
    // Recorded Thursday 17, today Friday 18: still the following session.
    expect(nextAuctionDate('2026-12-18', '2026-12-17')).toBe('2026-12-20');
    // Recorded Sunday 13, today Monday 14: Thursday 17.
    expect(nextAuctionDate('2026-12-14', '2026-12-13')).toBe('2026-12-17');
  });

  it('crosses a month and a year boundary', () => {
    // Thursday 24 Dec recorded -> Sunday 27 Dec.
    expect(nextAuctionDate('2026-12-24', '2026-12-24')).toBe('2026-12-27');
    // Thursday 31 Dec recorded -> Sunday 3 Jan 2027.
    expect(nextAuctionDate('2026-12-31', '2026-12-31')).toBe('2027-01-03');
    // Friday 1 Jan 2027, nothing recorded -> Sunday 3 Jan.
    expect(nextAuctionDate('2027-01-01')).toBe('2027-01-03');
  });

  it('uses the Cairo calendar, not UTC, at the day boundary', () => {
    // 21:30 UTC on Thursday 17 Dec is 23:30 in Cairo: still the 17th, and with the
    // 17th recorded the card reads Sunday 20 that same evening.
    const lateEvening = new Date('2026-12-17T21:30:00Z');
    expect(cairoToday(lateEvening)).toBe('2026-12-17');
    expect(nextAuctionDate(cairoToday(lateEvening), '2026-12-17')).toBe('2026-12-20');
    // 22:30 UTC on the 17th is already 00:30 on Friday 18 in Cairo: Sunday 20, and
    // nothing recorded for the 18th keeps it there rather than sliding to Thursday.
    const afterMidnight = new Date('2026-12-17T22:30:00Z');
    expect(cairoToday(afterMidnight)).toBe('2026-12-18');
    expect(nextAuctionDate(cairoToday(afterMidnight))).toBe('2026-12-20');
  });
});

describe('the next-auction card and what is recorded', () => {
  it('advances as soon as the session is in the table', () => {
    // The two rows he was looking at, on the day he was looking at them.
    const view = buildMarket(
      [
        { tenor: 182, sessionDate: '17/12/2026', yield: 25.909 },
        { tenor: 364, sessionDate: '17/12/2026', yield: 26.543 },
      ],
      '2026-12-17',
    );
    expect(view.market.nextAuction).toEqual({ date: '2026-12-20', lastRecordedDate: '2026-12-17' });
  });

  it('does not read an empty table as a recorded session', () => {
    // `lastRecordedDate` keeps its old fallback for the payload, but an empty table
    // must not push the card to the following session: nothing was fetched.
    const view = buildMarket([], '2026-12-17');
    expect(view.market.nextAuction).toEqual({ date: '2026-12-17', lastRecordedDate: '2026-12-17' });
  });
});

// The database stores session_date as DD/MM/YYYY, so that is what these use.
const rows = [
  { tenor: 91, sessionDate: '10/12/2026', yield: 25.13 },
  { tenor: 273, sessionDate: '10/12/2026', yield: 26.235 },
  { tenor: 91, sessionDate: '06/12/2026', yield: 25.254 },
  { tenor: 273, sessionDate: '06/12/2026', yield: 26.304 },
  { tenor: 91, sessionDate: '03/12/2026', yield: 24.917 },
  { tenor: 182, sessionDate: '06/12/2026', yield: 25.693 },
];

describe('session date parsing', () => {
  it('reads the stored DD/MM/YYYY format', () => {
    expect(parseSessionDate('10/12/2026')).toBe('2026-12-10');
    expect(parseSessionDate('03/01/2027')).toBe('2027-01-03');
  });

  it('passes ISO through unchanged', () => {
    expect(parseSessionDate('2026-12-10')).toBe('2026-12-10');
  });

  it('refuses anything else instead of guessing', () => {
    expect(() => parseSessionDate('2026/12/10')).toThrow();
    expect(() => parseSessionDate('10-12-2026')).toThrow();
    expect(() => parseSessionDate('')).toThrow();
  });
});

describe('mixed and broken rows', () => {
  it('sorts by real date, not by the text', () => {
    // As text, "10/12/2026" sorts before "06/12/2026"; as dates it must not.
    const view = buildMarket(rows, '2026-12-11');
    expect(view.market.quotes.find((q) => q.tenor === 91)?.lastAuctionDate).toBe('2026-12-10');
    expect(view.auctionRows[0]?.date).toBe('2026-12-10');
  });

  it('skips a row it cannot read and keeps going', () => {
    const view = buildMarket([...rows, { tenor: 91, sessionDate: 'not a date', yield: 1 }], '2026-12-11');
    expect(view.skipped).toBe(1);
    expect(view.market.totalAuctions).toBe(6);
    expect(view.market.quotes.find((q) => q.tenor === 91)?.yield).toBe(25.13);
  });
});

describe('market block', () => {
  const view = buildMarket(rows, '2026-12-11');

  it('takes the latest auction per tenor', () => {
    const q91 = view.market.quotes.find((q) => q.tenor === 91);
    expect(q91).toMatchObject({ yield: 25.13, lastAuctionDate: '2026-12-10', change: -0.124 });
  });

  it('leaves out a tenor with no data', () => {
    expect(view.market.quotes.map((q) => q.tenor)).toEqual([91, 182, 273]);
  });

  it('orders the trend oldest first', () => {
    const q91 = view.market.quotes.find((q) => q.tenor === 91);
    expect(q91?.trend).toEqual([24.917, 25.254, 25.13]);
  });

  it('counts every row and dates the block from the newest session', () => {
    expect(view.market.totalAuctions).toBe(6);
    expect(view.market.nextAuction).toEqual({ date: '2026-12-13', lastRecordedDate: '2026-12-10' });
  });

  it('gives every row a change against the same tenor', () => {
    const first = view.auctionRows.find((r) => r.date === '2026-12-10' && r.tenor === 91);
    const oldest = view.auctionRows.find((r) => r.date === '2026-12-03' && r.tenor === 91);
    expect(first?.change).toBe(-0.124);
    expect(oldest?.change).toBe(0);
  });

  it('builds a yield series per tenor, oldest first', () => {
    const series = view.yieldSeries.find((s) => s.tenor === 91);
    expect(series?.points.map((p) => p.date)).toEqual(['2026-12-03', '2026-12-06', '2026-12-10']);
  });

  it('survives an empty table', () => {
    const empty = buildMarket([], '2026-12-11');
    expect(empty.market.quotes).toEqual([]);
    expect(empty.market.totalAuctions).toBe(0);
    expect(empty.market.nextAuction.lastRecordedDate).toBe('2026-12-11');
  });
});
