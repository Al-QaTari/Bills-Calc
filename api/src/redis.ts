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
 * The snapshot key for one account, scoped to the rights it was built under.
 *
 * The body carries the account's access (`readOnly` or `readWrite`, and the state
 * behind it). A cached copy built before the Cairo midnight that ends a grace
 * month would still say `readWrite` after it, so the key carries the Cairo day,
 * the effective state and the paid date: a new day, a renewal or a suspension is
 * a different key, and the old entry can only expire.
 *
 * One key per account, never shared.
 */
export function snapshotKey(accountId: string, rights: string): string {
  return `bills:snapshot:${accountId}:${rights}`;
}
