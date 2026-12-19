import { json } from '../http';
import { PUBLIC_CACHE_HEADER } from '../cache';
import { enforceFeedLimit } from '../api-throttle';
import { TENORS } from '../market';
import type { RequestContext } from '../request-context';
import type { Env } from '../env';

/**
 * GET /v1/feed: the public market feed.
 *
 * The app used to read a JSON file committed to the repository, so the numbers
 * on the sign-in screen came from whatever the last pipeline run wrote, while
 * the screens after sign-in read the database. Two screens, two answers, and
 * the same person looking at both.
 *
 * This route returns the shape the app already decodes
 * (`lib/data/feed.dart`, schema 1) from the same `cbe_t_bills` rows the
 * authenticated snapshot reads, so the landing page and the market screen show
 * the same figures for the same tenors.
 *
 * What it may return: market data only, and nothing else. No account, no bill,
 * no session, no count of either. The query touches one table, and the test
 * beside this file fails if a user or bill field can reach the answer.
 */
interface RawRow {
  tenor: number;
  session_date: string;
  yield: number;
}

const WEEKDAYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

const CACHE_SECONDS = 300;

/** The newest session per tenor, and the one before it, for the change. */
function latestByTenor(rows: RawRow[]): Map<number, RawRow[]> {
  const byTenor = new Map<number, RawRow[]>();
  for (const row of rows) {
    const list = byTenor.get(row.tenor) ?? [];
    list.push(row);
    byTenor.set(row.tenor, list);
  }
  return byTenor;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Today on the Cairo calendar is not needed here: the feed reports the last session it has. */
function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function weekdayOf(isoDate: string): string {
  if (!ISO_DAY.test(isoDate)) return 'sunday';
  const date = new Date(`${isoDate}T00:00:00Z`);
  const day = date.getUTCDay();
  return WEEKDAYS[day] ?? 'sunday';
}

/**
 * One day on. A value this function cannot read must not throw: the route is
 * public and unauthenticated, and a single odd row used to turn the whole feed
 * into a 500. The guard is belt and braces behind the SQL above.
 */
function addDays(isoDate: string, days: number): string {
  if (!ISO_DAY.test(isoDate)) return todayIso();
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export async function getFeed(request: Request, env: Env, ctx: RequestContext): Promise<Response> {
  // This is the only route that reads the database without a session, so it is the
  // only one a stranger can hammer. One counter per address, sixty a minute, and a
  // refusal costs one write and never reaches the query below.
  await enforceFeedLimit(ctx.db(), request, env);

  // `auction_date_key` is the same function the snapshot's queries use, and it
  // is what turns both source formats (2026-12-13 and 13/12/2026) into one ISO
  // key. Selecting it, rather than the raw column, is the fix for the 500 this
  // route answered in production: the raw column carries DD/MM/YYYY rows, and
  // `new Date('13/12/2026T00:00:00Z')` is an Invalid Date, so the next-auction
  // arithmetic threw a RangeError and the Worker returned the generic envelope.
  const rows = await ctx.db().unsafe<RawRow[]>(
    `select tenor, auction_date_key(session_date) as session_date, "yield"::float8 as yield
       from cbe_t_bills
      where auction_date_key(session_date) is not null
      order by auction_date_key(session_date) desc nulls last, tenor
      limit 4000`,
  );

  const sessions: { date: string; yields: Record<string, number> }[] = [];
  const seen = new Map<string, Record<string, number>>();
  for (const row of rows) {
    let bucket = seen.get(row.session_date);
    if (!bucket) {
      bucket = {};
      seen.set(row.session_date, bucket);
      sessions.push({ date: row.session_date, yields: bucket });
    }
    bucket[String(row.tenor)] = row.yield;
  }

  const dataAsOf = sessions[0]?.date && ISO_DAY.test(sessions[0].date)
    ? sessions[0].date
    : addDays(todayIso(), -1);
  // A tenor with no rows at all still needs a string, and the newest session we
  // do have is the only honest source for it. It is never a hardcoded Sunday.
  const fallbackDay = weekdayOf(dataAsOf);

  const byTenor = latestByTenor(rows);
  const tenors = TENORS.map((days) => {
    const series = byTenor.get(days) ?? [];
    const latest = series[0];
    if (!latest) return { days, auction_day: fallbackDay, latest: null };
    const previous = series[1];
    return {
      days,
      auction_day: weekdayOf(latest.session_date),
      latest: {
        session: latest.session_date,
        yield: latest.yield,
        change_pp: previous ? Number((latest.yield - previous.yield).toFixed(3)) : 0,
      },
    };
  });

  // The CBE runs two auctions a week: Sunday for the 91 and 273 day bills,
  // Thursday for the 182 and 364. So the auction weekdays are the weekdays the
  // tenors actually last ran on, read from the rows, and the next auction is the
  // earliest day after the last session that falls on one of them. Walking to
  // the same weekday as the last session only ever found the next Sunday, which
  // is how the card came to say 20/12 instead of Thursday 17/12.
  const auctionDays = new Set<string>();
  for (const tenor of tenors) {
    if (tenor.latest) auctionDays.add(tenor.auction_day);
  }
  if (auctionDays.size === 0) auctionDays.add(fallbackDay);
  let nextDate = addDays(dataAsOf, 1);
  for (let step = 0; step < 7; step += 1) {
    if (auctionDays.has(weekdayOf(nextDate))) break;
    nextDate = addDays(nextDate, 1);
  }

  return json(
    {
      schema: 1,
      generated_at: new Date().toISOString(),
      basis_days: 365,
      data_as_of: dataAsOf,
      next_auction: { date: nextDate, day: weekdayOf(nextDate) },
      tenors,
      sessions,
    },
    // Market data only, the same answer for everybody, and CACHE_SECONDS is the
    // only place the number lives. The `cache-control` is for anything that reads
    // this route's answer directly; the marker is what survives the Worker's
    // wrapper in index.ts, which otherwise overwrites every response with
    // `private, no-store` - that is how a public route came to be cached nowhere.
    {
      headers: {
        'cache-control': `public, max-age=${CACHE_SECONDS}`,
        [PUBLIC_CACHE_HEADER]: `public, max-age=${CACHE_SECONDS}`,
      },
    },
  );
}
