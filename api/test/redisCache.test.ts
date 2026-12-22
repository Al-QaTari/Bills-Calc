import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { cacheBumpGeneration, cacheDelete, cacheEnabled, cacheGeneration, cacheGet, cacheSet, snapshotKey } from '../src/redis';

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
    expect(await cacheGet(env(), snapshotKey('acct-1', '2026-12-15|active|2027-01-01', '0'))).toBe('value');
    await cacheSet(env(), snapshotKey('acct-1', '2026-12-15|active|2027-01-01', '0'), 'body', 20);
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe(
      'https://eu1-example.upstash.io/set/bills%3Asnapshot%3Aacct-1%3A2026-12-15%7Cactive%7C2027-01-01%3A0?EX=20',
    );
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer token');
  });

  it('never throws when Redis is down', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));
    expect(await cacheGet(env(), 'k')).toBeNull();
    await expect(cacheDelete(env(), 'k')).resolves.toBeUndefined();
  });

  it('reads the generation, and answers zero when there is none', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ result: null })));
    vi.stubGlobal('fetch', fetchMock);
    expect(await cacheGeneration(env(), 'acct-1')).toBe('0');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://eu1-example.upstash.io/get/bills%3Asnapshot-generation%3Aacct-1',
    );
    vi.stubGlobal('fetch', vi.fn(async (_url: string) => new Response(JSON.stringify({ result: '7' }))));
    expect(await cacheGeneration(env(), 'acct-1')).toBe('7');
    // Anything that is not a counter reads as zero: a cache must never invent one.
    vi.stubGlobal('fetch', vi.fn(async (_url: string) => new Response(JSON.stringify({ result: 'seven' }))));
    expect(await cacheGeneration(env(), 'acct-1')).toBe('0');
  });

  it('bumps the generation with INCR, and does nothing while the cache is off', async () => {
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ result: 3 })));
    vi.stubGlobal('fetch', fetchMock);
    await cacheBumpGeneration(env(), 'acct-1');
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://eu1-example.upstash.io/incr/bills%3Asnapshot-generation%3Aacct-1');
    expect(init.method).toBe('POST');
    const off = vi.fn();
    vi.stubGlobal('fetch', off);
    await cacheBumpGeneration(env({ UPSTASH_REDIS_REST_TOKEN: '' }), 'acct-1');
    expect(off).not.toHaveBeenCalled();
  });

  it('treats a non-200 answer as a miss', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await cacheGet(env(), 'k')).toBeNull();
  });
});
