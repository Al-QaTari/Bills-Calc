import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import {
  cacheBumpGeneration,
  cacheDelete,
  cacheEnabled,
  cacheGeneration,
  cacheGet,
  cacheSet,
  cacheSuspended,
  snapshotGenerationKey,
  snapshotKey,
} from '../src/redis';

const env = (over: Partial<Env> = {}): Env =>
  ({
    UPSTASH_REDIS_REST_URL: 'https://eu1-example.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'token',
    ...over,
  }) as Env;

afterEach(() => vi.unstubAllGlobals());

/** What Redis holds for one key, so a set can be read back the way it would be. */
function redis(initial: Record<string, string | null> = {}) {
  const store = new Map<string, string | null>(Object.entries(initial));
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const path = decodeURIComponent(new URL(url).pathname);
    const [verb, ...rest] = path.split('/').slice(1);
    const key = rest[0] ?? '';
    if (verb === 'get') return new Response(JSON.stringify({ result: store.get(key) ?? null }));
    if (verb === 'set') {
      const exists = store.has(key) && store.get(key) !== null;
      const nx = new URL(url).searchParams.has('NX');
      if (nx && exists) return new Response(JSON.stringify({ result: null }));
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
    await cacheBumpGeneration(env({ UPSTASH_REDIS_REST_TOKEN: '' }), 'acct-1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads and writes with the bearer token and an expiry', async () => {
    const { calls } = redis({ [snapshotKey('acct-1', '2026-12-15|active|2027-01-01', '0')]: 'value' });
    const key = snapshotKey('acct-1', '2026-12-15|active|2027-01-01', '0');
    expect(await cacheGet(env(), key)).toBe('value');
    expect(await cacheSet(env(), key, 'body', 20)).toBe(true);
    const set = calls[1]!;
    expect(set.url).toBe(
      'https://eu1-example.upstash.io/set/bills%3Asnapshot%3Aacct-1%3A2026-12-15%7Cactive%7C2027-01-01%3A0?EX=20',
    );
    expect((set.init?.headers as Record<string, string>).authorization).toBe('Bearer token');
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

  /**
   * The generation is an answer or it is nothing. "Nothing" used to be the string
   * "0" - the same thing a fresh account has - so a read that failed was treated
   * as a read that said "no write has ever happened", and the copies written
   * under zero were served.
   */
  it('answers null, not zero, when the generation cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('connection refused');
    }));
    expect(await cacheGeneration(env(), 'acct-1')).toBeNull();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await cacheGeneration(env(), 'acct-1')).toBeNull();
  });

  /**
   * A lost generation key (evicted, flushed, expired) used to restart the counter
   * at zero, which made every copy written under the previous zero reachable
   * again. The token is minted instead: a namespace nothing was ever written
   * under, so those copies are unreachable rather than current.
   */
  it('mints a fresh token when the generation key is missing, never zero', async () => {
    const { calls, store } = redis();
    const generation = await cacheGeneration(env(), 'acct-1');
    expect(generation).not.toBe('0');
    expect(generation).toMatch(/^[0-9a-f]{24}$/);
    expect(store.get(snapshotGenerationKey('acct-1'))).toBe(generation);
    const mint = calls[1]!;
    expect(new URL(mint.url).searchParams.has('NX')).toBe(true);
    expect(new URL(mint.url).searchParams.get('EX')).toBeTruthy();
    // A second reader finds the token that is already there.
    expect(await cacheGeneration(env(), 'acct-1')).toBe(generation);
  });

  it('bumps by writing a new token and reading it back', async () => {
    const { calls, store } = redis({ [snapshotGenerationKey('acct-1')]: 'old-token' });
    expect(await cacheBumpGeneration(env(), 'acct-1')).toBe(true);
    const current = store.get(snapshotGenerationKey('acct-1'));
    expect(current).not.toBe('old-token');
    expect(current).toMatch(/^[0-9a-f]{24}$/);
    expect(calls.map((call) => new URL(call.url).pathname.split('/')[1])).toEqual(['set', 'get']);
  });

  it('repeats the bump when the write cannot be confirmed', async () => {
    let sets = 0;
    let lastWritten: string | null = null;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const verb = new URL(url).pathname.split('/')[1];
      if (verb === 'set') {
        sets += 1;
        lastWritten = typeof init?.body === 'string' ? init.body : null;
        // The first write is accepted and then lost, which is what a dropped
        // response looks like from here.
        return new Response(JSON.stringify({ result: 'OK' }));
      }
      return new Response(JSON.stringify({ result: sets >= 2 ? lastWritten : 'stale' }));
    }));
    expect(await cacheBumpGeneration(env(), 'acct-2')).toBe(true);
    expect(sets).toBe(2);
  });

  it('reports a bump it could not land, and stops this isolate reading the cache', async () => {
    expect(cacheSuspended()).toBe(false);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 500 })));
    expect(await cacheBumpGeneration(env(), 'acct-3')).toBe(false);
    expect(cacheSuspended()).toBe(true);
  });
});
