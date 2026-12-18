import { ApiError } from './errors';
import type { Sql } from './db';

/**
 * The per-account ceiling on the rest of the API.
 *
 * أ٠٤ covered sign-in and the access code, the two routes an attacker guesses on.
 * Everything else was unguarded: a signed-in client that retries in a loop, a
 * script holding a token, or one runaway scroll could call the snapshot as fast
 * as the network allowed, and every call is a Neon query on a free plan. This is
 * the same idea as `auth_throttle` (006), with a fixed window instead of a
 * failure counter: one row per account, bumped in one statement per request.
 *
 * The limit is 120 requests a minute per account - two a second, sustained. The
 * app's normal pattern is one snapshot on open plus a mutation now and then, and
 * each mutation returns a fresh snapshot, so a busy minute is a handful of calls;
 * even paging the wallet one page at a time fits inside 120. What it does stop is
 * a loop: at 120 the answer is a 429 with Retry-After, and the client waits out
 * the rest of the window instead of spending the month's compute in an hour.
 *
 * One row per account, not per request: the table is as big as the account list.
 * The daily cron deletes windows older than a day (index.ts).
 */
export const API_WINDOW_SECONDS = 60;
export const API_WINDOW_REQUESTS = 120;

/** The public feed's own window: sixty requests a minute per address. */
export const FEED_WINDOW_SECONDS = 60;
export const FEED_WINDOW_REQUESTS = 60;

export interface ApiLimitState {
  used: number;
  retryAfterSeconds: number;
}

/**
 * Count this request and refuse it when the window is spent.
 *
 * One statement, so a request that is over the limit costs one write and nothing
 * else: the caller never reaches the handler, the account's own scope is never
 * opened, and no bill row is read.
 */
export async function enforceApiLimit(sql: Sql, accountId: string): Promise<ApiLimitState> {
  return countAndRefuse(sql, `acct:${accountId}`, API_WINDOW_SECONDS, API_WINDOW_REQUESTS, 'حساب');
}

/**
 * The public market feed: the one route that reads the database without a session.
 *
 * Keyed on the address Cloudflare saw, sixty requests a minute, and kept in the
 * same table as the per-account window (the daily cron prunes both). A refused
 * caller costs one write and never reaches the 4000-row query.
 */
export async function enforceFeedLimit(sql: Sql, request: Request): Promise<ApiLimitState> {
  const ip =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'unknown';
  return countAndRefuse(sql, `feed:${ip}`, FEED_WINDOW_SECONDS, FEED_WINDOW_REQUESTS, 'عنوان');
}

/** The window itself: one row per subject, bumped in one statement. */
async function countAndRefuse(
  sql: Sql,
  subject: string,
  windowSeconds: number,
  limit: number,
  what: string,
): Promise<ApiLimitState> {
  const rows = await sql.unsafe<{ used: number; age_seconds: number }[]>(
    `insert into api_throttle (subject, window_started_at, used)
       values ($1, now(), 1)
     on conflict (subject) do update
       set used = case
             when api_throttle.window_started_at < now() - interval '${windowSeconds} seconds' then 1
             else api_throttle.used + 1
           end,
           window_started_at = case
             when api_throttle.window_started_at < now() - interval '${windowSeconds} seconds' then now()
             else api_throttle.window_started_at
           end
     returning used,
               greatest(0, extract(epoch from (now() - window_started_at))::int) as age_seconds`,
    [subject],
  );

  const row = rows[0];
  const used = Number(row?.used ?? 1);
  const age = Number(row?.age_seconds ?? 0);
  const retryAfterSeconds = Math.max(1, windowSeconds - age);
  if (used <= limit) return { used, retryAfterSeconds: 0 };

  throw new ApiError(
    429,
    'rate_limited',
    `طلبات كثيرة من هذا ${what} في وقت قصير. انتظر لحظات ثم أعد المحاولة.`,
    { retryAfter: retryAfterSeconds },
  );
}

/**
 * Drops windows that are a day old. Called by the daily cron, so the table holds
 * one row per account rather than one per account per day forever.
 */
export async function pruneApiThrottle(sql: Sql): Promise<number> {
  const rows = await sql.unsafe<{ subject: string }[]>(
    `delete from api_throttle where window_started_at < now() - interval '1 day' returning subject`,
  );
  return rows.length;
}
