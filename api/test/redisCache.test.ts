import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { cacheDelete, cacheEnabled, cacheGet, cacheSet, snapshotKey } from '../src/redis';

const env = (over: Partial<Env> = {}): Env =>
  ({
    UPSTASH_REDIS_REST_URL: 'https://eu1-example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'token',
    ...over,
  }) as Env;

afterEach(() => vi.unstubAllGlobals());

describe('the Upstash cache', () => {
  it('is off, and silently does nothing, until both values are set', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(cacheEnabled(env({ UPSTASH_REDIS_REST_URL: '' }))).toBe(false);
    expect(await cacheGet(env({ UPSTASH_REDIS_REST_TOKEN: '' }), 'k')).toBeNull();
    await cacheSet(env({ UPSTASH_REDIS_REST_URL: '' }), 'k', 'v', 20);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads and writes with the bearer token and an expiry', async () => {
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify({ result: 'value' })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await cacheGet(env(), snapshotKey('acct-1', '2026-12-15|active|2027-01-01'))).toBe('value');
    await cacheSet(env(), snapshotKey('acct-1', '2026-12-15|active|2027-01-01'), 'body', 20);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe('https://eu1-example.upstash.io/set/bills%3Asnapshot%3Aacct-1%3A2026-12-15%7Cactive%7C2027-01-01?EX=20');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer token');
  });

  it('never throws when Redis is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));
    expect(await cacheGet(env(), 'k')).toBeNull();
    await expect(cacheDelete(env(), 'k')).resolves.toBeUndefined();
  });

  it('treats a non-200 answer as a miss', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await cacheGet(env(), 'k')).toBeNull();
  });
});
