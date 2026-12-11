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
    expect(view.market.totalAuctions).toBe(3);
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

  it('counts auction sessions, not tenor rows, and dates the block from the newest', () => {
    // Six rows over three sessions: the app prints this as «3 عطاء مسجل».
    expect(view.market.totalAuctions).toBe(3);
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
