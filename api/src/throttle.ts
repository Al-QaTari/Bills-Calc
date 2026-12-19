import type { Sql } from './db';
import { clientAddress } from './client-address';

/**
 * The durable half of sign-in rate limiting.
 *
 * One row per subject in `auth_throttle` (sql/006). أ٠٤ fixes the rule: six
 * attempts in ten minutes, keyed by (IP + account), and the seventh answer is a
 * 429 with Retry-After. The Worker asks before it does anything expensive, so a
 * blocked caller never reaches Google, the code table or the database beyond one
 * row read.
 *
 * The Cloudflare rules in front of the Worker are the first line; this is the
 * one that follows an account across colos and isolates.
 */

export const WINDOW_ATTEMPTS = 6;
export const WINDOW_SECONDS = 10 * 60;

export interface ThrottleState {
  blocked: boolean;
  retryAfterSeconds: number;
}

/**
 * How long the caller waits after its `failures`-th failed attempt in this
 * window. The six allowed attempts are spent without a wait; the sixth failure
 * closes the window, so the seventh attempt is the one that is refused, and it
 * waits out the rest of the ten minutes.
 */
export function delayFor(failures: number, secondsSinceFirst = 0): number {
  if (failures < WINDOW_ATTEMPTS) return 0;
  return Math.max(WINDOW_SECONDS - Math.floor(secondsSinceFirst), 1);
}

export async function checkThrottle(sql: Sql, subject: string): Promise<ThrottleState> {
  const rows = await sql.unsafe<{ blocked_until: string | null }[]>(
    'select blocked_until::text as blocked_until from auth_throttle where subject = $1',
    [subject],
  );
  const until = rows[0]?.blocked_until;
  if (!until) return { blocked: false, retryAfterSeconds: 0 };
  const remaining = Math.ceil((new Date(until).getTime() - Date.now()) / 1000);
  return remaining > 0
    ? { blocked: true, retryAfterSeconds: remaining }
    : { blocked: false, retryAfterSeconds: 0 };
}

export async function recordFailure(sql: Sql, subject: string): Promise<ThrottleState> {
  // A window that has gone quiet for ten minutes starts over: the counter is
  // one, not a lifetime tally.
  const rows = await sql.unsafe<{ failures: number; age_seconds: number }[]>(
    `insert into auth_throttle (subject, failures, last_failed_at, blocked_until)
       values ($1, 1, now(), null)
     on conflict (subject) do update
       set failures = case
             when auth_throttle.last_failed_at < now() - interval '${WINDOW_SECONDS} seconds' then 1
             else auth_throttle.failures + 1
           end,
           last_failed_at = now()
     returning failures,
               greatest(0, extract(epoch from (now() - coalesce(
                 case when auth_throttle.last_failed_at < now() - interval '${WINDOW_SECONDS} seconds'
                      then now() else auth_throttle.last_failed_at end,
                 now())))::int) as age_seconds`,
    [subject],
  );
  const failures = Number(rows[0]?.failures ?? 1);
  const delay = delayFor(failures, Number(rows[0]?.age_seconds ?? 0));
  if (delay === 0) return { blocked: false, retryAfterSeconds: 0 };
  const blocked = await sql.unsafe<{ blocked_until: string }[]>(
    `update auth_throttle
        set blocked_until = now() + ($2 || ' seconds')::interval
      where subject = $1
      returning blocked_until::text as blocked_until`,
    [subject, String(delay)],
  );
  return { blocked: true, retryAfterSeconds: delay, blockedUntil: blocked[0]?.blocked_until } as ThrottleState;
}

export async function clearThrottle(sql: Sql, subject: string): Promise<void> {
  await sql.unsafe('delete from auth_throttle where subject = $1', [subject]);
}

/**
 * The subject for a route that knows the account: the address and the account
 * together, so one phone hammering one account cannot lock out another account
 * behind the same address, and the same account cannot be attacked from many
 * addresses without each one being counted.
 */
export function accountSubject(
  request: Request,
  accountId: string,
  env: { PROXY_TOKEN?: string },
): string {
  return `${ipSubject(request, env)}|acct:${accountId}`;
}

/** The subject for the Google route: the caller's address (src/client-address.ts). */
export function ipSubject(request: Request, env: { PROXY_TOKEN?: string }): string {
  return `ip:${clientAddress(request, env)}`;
}
