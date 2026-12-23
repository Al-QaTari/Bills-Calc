import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { cacheDelete, cacheEnabled, cacheGet, cacheSet, snapshotKey } from '../src/redis';

/**
 * The cache stores copies. It does not decide whether a copy is current - that is
 * the per-account counter in the database (sql/049) - so the only thing this file
 * has to get right is: a failure is a miss, never an answer.
 */
const env = (over: Partial<Env> = {}): Env =>
  ({
    UPSTASH_REDIS_REST_URL: 'https://eu1-example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'token',
    ...over,
  }) as Env;

afterEach(() => vi.unstubAllGlobals());

function redis(initial: Record<string, string | null> = {}) {
  const store = new Map<string, string | null>(Object.entries(initial));
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const path = decodeURIComponent(new URL(url).pathname);
    const [verb, ...rest] = path.split('/').slice(1);
    const key = rest.join('/');
    if (verb === 'get') return new Response(JSON.stringify({ result: store.get(key) ?? null }));
    if (verb === 'set') {
      store.set(key, typeof init?.body === 'string' ? init.body : null);
      return new Response(JSON.stringify({ result: 'OK' }));
    }
    if (verb === 'del') {
      store.delete(key);
      return new Response(JSON.stringify({ result: 1 }));
    }
    return new Response(JSON.stringify({ result: null }));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { store, calls, fetchMock };
}

describe('the Upstash cache', () => {
  it('is off, and silently does nothing, until both values are set', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(cacheEnabled(env({ UPSTASH_REDIS_REST_URL: '' }))).toBe(false);
    expect(await cacheGet(env({ UPSTASH_REDIS_REST_TOKEN: '' }), 'k')).toBeNull();
    expect(await cacheSet(env({ UPSTASH_REDIS_REST_URL: '' }), 'k', 'v', 20)).toBe(false);
    await cacheDelete(env({ UPSTASH_REDIS_REST_URL: '' }), 'k');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads and writes with the bearer token and an expiry', async () => {
    const key = snapshotKey('acct-1', '2026-12-15|active|2027-01-01', '4');
    const { calls } = redis({ [key]: 'value' });
    expect(await cacheGet(env(), key)).toBe('value');
    expect(await cacheSet(env(), key, 'body', 20)).toBe(true);
    const set = calls[1]!;
    expect(set.url).toBe(
      'https://eu1-example.upstash.io/set/bills%3Asnapshot%3Aacct-1%3A2026-12-15%7Cactive%7C2027-01-01%3A4?EX=20',
    );
    expect((set.init?.headers as Record<string, string>).authorization).toBe('Bearer token');
  });

  it('answers a miss, never a value, when Redis is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));
    expect(await cacheGet(env(), 'k')).toBeNull();
    await expect(cacheDelete(env(), 'k')).resolves.toBeUndefined();
  });

  it('answers a miss on a non-200 answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await cacheGet(env(), 'k')).toBeNull();
    expect(await cacheSet(env(), 'k', 'v', 20)).toBe(false);
  });

  it('answers a miss when the stored value is empty', async () => {
    redis({ k: '' });
    expect(await cacheGet(env(), 'k')).toBeNull();
  });

  it('keeps the generation in the key, so a copy can never be shared across accounts', () => {
    expect(snapshotKey('a', 'r', '1')).toBe('bills:snapshot:a:r:1');
    expect(snapshotKey('a', 'r', '1')).not.toBe(snapshotKey('a', 'r', '2'));
    expect(snapshotKey('a', 'r', '1')).not.toBe(snapshotKey('b', 'r', '1'));
  });
});
