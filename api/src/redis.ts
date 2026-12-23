import type { Env } from './env';

/**
 * Upstash Redis over its REST API.
 *
 * The Worker cannot open a socket to a Redis server, so it uses the same Upstash
 * database the Python side uses through its HTTP interface. Two values, both
 * Worker secrets: UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. With
 * either missing every call here is a no-op and the API behaves exactly as it
 * does today, so nothing breaks before he sets them.
 *
 * This file stores copies and nothing else. It does not decide whether a copy is
 * current: that answer is the per-account counter in the database (sql/049), read
 * inside the request and moved inside the transaction that changed the data. It
 * used to live here, as a counter this file bumped after the commit - and a bump
 * that failed left the old generation current, so the copies written under it
 * kept being served. A cache that is also the authority on its own freshness can
 * vouch for a stale copy when it is the thing that broke.
 *
 * So: a failure here is always a miss, never a stale hit. A read that did not
 * arrive returns `null`, and the caller builds the answer from the database.
 */

const TIMEOUT_MS = 800;

function endpoint(env: Env): { url: string; token: string } | null {
  const url = (env.UPSTASH_REDIS_REST_URL ?? '').trim().replace(/\/$/, '');
  const token = (env.UPSTASH_REDIS_REST_TOKEN ?? '').trim();
  if (url === '' || token === '') return null;
  return { url, token };
}

export function cacheEnabled(env: Env): boolean {
  return endpoint(env) !== null;
}

/**
 * One REST call, with the answer and whether it arrived kept apart.
 *
 * `ok: false` means the call did not produce a trustworthy answer: the network
 * failed, the request timed out, or Redis answered something that is not a 200.
 * A caller that cannot tell that apart from "the key holds nothing" is how a
 * cache starts reporting its own failures as data.
 */
type Reply = { ok: true; result: unknown } | { ok: false };

async function call(env: Env, path: string, init: RequestInit = {}): Promise<Reply> {
  const target = endpoint(env);
  if (!target) return { ok: false };
  try {
    const response = await fetch(`${target.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false };
    const body = (await response.json()) as { result?: unknown } | null;
    return { ok: true, result: body?.result ?? null };
  } catch {
    // A cache that is down must never take the API with it. The failure is
    // returned, not swallowed into a value.
    return { ok: false };
  }
}

export async function cacheGet(env: Env, key: string): Promise<string | null> {
  const reply = await call(env, `/get/${encodeURIComponent(key)}`);
  if (!reply.ok) return null;
  const value = reply.result;
  return typeof value === 'string' && value !== '' ? value : null;
}

export async function cacheSet(env: Env, key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const reply = await call(env, `/set/${encodeURIComponent(key)}?EX=${ttlSeconds}`, {
    method: 'POST',
    body: value,
    headers: { 'content-type': 'text/plain' },
  });
  return reply.ok;
}

export async function cacheDelete(env: Env, key: string): Promise<void> {
  await call(env, `/del/${encodeURIComponent(key)}`, { method: 'POST' });
}

/**
 * The snapshot key for one account, scoped to the rights it was built under and to
 * the generation of that account's data.
 *
 * Two things can make a cached copy wrong, and the key answers both:
 *
 * 1. The body carries the account's access (`readOnly` or `readWrite`, and the state
 *    behind it). A cached copy built before the Cairo midnight that ends a grace
 *    month would still say `readWrite` after it, so the key carries the Cairo day,
 *    the effective state and the paid date: a new day, a renewal or a suspension is
 *    a different key.
 * 2. The rows themselves. The generation comes from `snapshot_generation`
 *    (sql/049), which a write moves inside its own transaction. A copy stored
 *    under generation N can only be served while the counter still says N, which
 *    means no write has committed since - and a write that commits cannot leave
 *    the counter behind, because they are the same transaction.
 *
 * One key per account and generation, never shared.
 */
export function snapshotKey(accountId: string, rights: string, generation: string | number): string {
  return `bills:snapshot:${accountId}:${rights}:${generation}`;
}
