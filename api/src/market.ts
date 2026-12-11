/**
 * Market block of the snapshot, built from cbe_t_bills rows.
 * Pure functions only: no database, no clock, easy to test.
 */

export const TENORS = [91, 182, 273, 364] as const;

/**
 * One row as stored by the Python scraper: tenor, session date, yield percent.
 *
 * The database stores session_date as TEXT in DD/MM/YYYY (DATE_FORMAT in
 * scripts/sync_sqlite_copy.py, and the SQLite index sorts it with SUBSTR for
 * exactly that reason). Everything this module returns is ISO YYYY-MM-DD,
 * because that is what the app and the contract use.
 */
export interface AuctionRowInput {
  tenor: number;
  sessionDate: string;
  yield: number;
}

/** Accepts DD/MM/YYYY (what the database holds) and ISO (what we emit). */
export function parseSessionDate(raw: string): string {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(raw.trim());
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  throw new Error(`unrecognised session_date: ${raw}`);
}

export interface TenorQuote {
  tenor: number;
  yield: number;
  change: number;
  lastAuctionDate: string;
  trend: number[];
}

export interface AuctionRow {
  date: string;
  tenor: number;
  yield: number;
  change: number;
}

export interface YieldPoint {
  date: string;
  value: number;
}

export interface YieldSeries {
  tenor: number;
  points: YieldPoint[];
}

export interface MarketBlock {
  nextAuction: { date: string; lastRecordedDate: string };
  /**
   * How many auction sessions have been recorded. One session quotes several
   * tenors, so this counts distinct session dates, not rows: the app prints it
   * as «N عطاء مسجل», and counting rows made it read 301 for 149 sessions.
   */
  totalAuctions: number;
  quotes: TenorQuote[];
}

export const TREND_POINTS = 7;
export const SERIES_POINTS = 13;
export const AUCTION_ROWS_LIMIT = 500;

/** Today's date on the Cairo calendar, as YYYY-MM-DD. */
export function cairoToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Next auction day: Thursday or Sunday, whichever comes first, and today counts
 * if today is an auction day. Same rule as get_next_auction_date() in
 * ui/home_page.py, so the app and the Streamlit page never disagree.
 */
export function nextAuctionDate(todayIso: string): string {
  const [year, month, day] = todayIso.split('-').map(Number) as [number, number, number];
  const today = new Date(Date.UTC(year, month - 1, day));
  const jsDay = today.getUTCDay(); // 0 = Sunday
  const pythonDay = (jsDay + 6) % 7; // 0 = Monday, 6 = Sunday
  const daysToThursday = (3 - pythonDay + 7) % 7;
  const daysToSunday = (6 - pythonDay + 7) % 7;
  const pick = daysToThursday < daysToSunday ? daysToThursday : daysToSunday;
  return isoDate(new Date(today.getTime() + pick * 86_400_000));
}

function isoDate(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

interface NormalisedRow {
  tenor: number;
  date: string; // ISO
  yield: number;
}

function byDateDesc(a: NormalisedRow, b: NormalisedRow): number {
  return a.date < b.date ? 1 : a.date > b.date ? -1 : a.tenor - b.tenor;
}

export interface MarketView {
  market: MarketBlock;
  auctionRows: AuctionRow[];
  yieldSeries: YieldSeries[];
  /** Rows whose session_date could not be read. Should always be 0. */
  skipped: number;
}

export function buildMarket(rows: AuctionRowInput[], todayIso: string): MarketView {
  const normalised: NormalisedRow[] = [];
  let skipped = 0;
  for (const row of rows) {
    try {
      normalised.push({ tenor: row.tenor, date: parseSessionDate(row.sessionDate), yield: row.yield });
    } catch {
      // One unreadable row must not take the whole snapshot down.
      skipped += 1;
    }
  }
  const sorted = normalised.sort(byDateDesc);
  const perTenor = new Map<number, NormalisedRow[]>();
  for (const row of sorted) {
    const list = perTenor.get(row.tenor);
    if (list) list.push(row);
    else perTenor.set(row.tenor, [row]);
  }

  const quotes: TenorQuote[] = [];
  const yieldSeries: YieldSeries[] = [];
  for (const tenor of TENORS) {
    const series = perTenor.get(tenor) ?? [];
    const latest = series[0];
    if (!latest) continue;
    const previous = series[1];
    quotes.push({
      tenor,
      yield: round(latest.yield, 3),
      change: previous ? round(latest.yield - previous.yield, 3) : 0,
      lastAuctionDate: latest.date,
      trend: series.slice(0, TREND_POINTS).map((r) => round(r.yield, 3)).reverse(),
    });
    yieldSeries.push({
      tenor,
      points: series
        .slice(0, SERIES_POINTS)
        .map((r) => ({ date: r.date, value: round(r.yield, 3) }))
        .reverse(),
    });
  }

  const auctionRows: AuctionRow[] = [];
  for (const row of sorted.slice(0, AUCTION_ROWS_LIMIT)) {
    const series = perTenor.get(row.tenor) ?? [];
    const index = series.findIndex((r) => r.date === row.date && r.yield === row.yield);
    const previous = index >= 0 ? series[index + 1] : undefined;
    auctionRows.push({
      date: row.date,
      tenor: row.tenor,
      yield: round(row.yield, 3),
      change: previous ? round(row.yield - previous.yield, 3) : 0,
    });
  }

  const latestDate = sorted[0]?.date ?? todayIso;

  return {
    market: {
      nextAuction: { date: nextAuctionDate(todayIso), lastRecordedDate: latestDate },
      totalAuctions: new Set(normalised.map((row) => row.date)).size,
      quotes,
    },
    auctionRows,
    yieldSeries,
    skipped,
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
