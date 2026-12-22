import type { Env } from './env';

/**
 * Upstash Redis over its REST API.
 *
 * The Worker cannot open a socket to a Redis server, so it uses the same Upstash
 * database the Python side uses through its HTTP interface. Two values, both
 * Worker secrets: UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN. With
 * either missing every call here is a no-op and the API behaves exactly as it
 * does today, so nothing breaks before he sets them.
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

async function call(env: Env, path: string, init: RequestInit = {}): Promise<unknown> {
  const target = endpoint(env);
  if (!target) return null;
  try {
    const response = await fetch(`${target.url}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${target.token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    // A cache that is down must never take the API with it.
    return null;
  }
}

export async function cacheGet(env: Env, key: string): Promise<string | null> {
  const body = (await call(env, `/get/${encodeURIComponent(key)}`)) as { result?: unknown } | null;
  return typeof body?.result === 'string' ? body.result : null;
}

export async function cacheSet(env: Env, key: string, value: string, ttlSeconds: number): Promise<void> {
  await call(env, `/set/${encodeURIComponent(key)}?EX=${ttlSeconds}`, {
    method: 'POST',
    body: value,
    headers: { 'content-type': 'text/plain' },
  });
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
 * 2. The rows themselves. A reader can start before a write commits, finish after
 *    it, and publish what it read - a copy older than the write, living for its
 *    whole lifetime. The generation is bumped once per commit (below), so every
 *    entry written under the old generation is unreachable the moment the bump
 *    lands, and can only expire.
 *
 * One key per account and generation, never shared.
 */
export function snapshotKey(accountId: string, rights: string, generation: string | number): string {
  return `bills:snapshot:${accountId}:${rights}:${generation}`;
}

/** The counter a write bumps: one per account, never shared. */
export function snapshotGenerationKey(accountId: string): string {
  return `bills:snapshot-generation:${accountId}`;
}

/** The generation a reader builds and looks up its key under. Missing means zero. */
export async function cacheGeneration(env: Env, accountId: string): Promise<string> {
  if (!cacheEnabled(env)) return '0';
  const value = await cacheGet(env, snapshotGenerationKey(accountId));
  const trimmed = (value ?? '').trim();
  return /^\d+$/.test(trimmed) ? trimmed : '0';
}

/**
 * A write landed: move the account to the next generation.
 *
 * Bumping instead of deleting is what closes the race. A delete can be undone by a
 * reader that started before the commit and stores its stale copy afterwards; a
 * bump cannot, because that reader stores under the generation it started in, and
 * every reader after the commit looks under the next one. The old entries expire
 * on their own twenty-second TTL.
 */
export async function cacheBumpGeneration(env: Env, accountId: string): Promise<void> {
  if (!cacheEnabled(env)) return;
  await call(env, `/incr/${encodeURIComponent(snapshotGenerationKey(accountId))}`, { method: 'POST' });
}
