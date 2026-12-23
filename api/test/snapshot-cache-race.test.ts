import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { getSnapshot } from '../src/handlers/snapshot';
import { patchNotificationPrefs } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Row 10: the stale write that outlives a commit.
 *
 * The cache used to be one key per account that every write deleted after its
 * commit. That is not enough: a read that starts before the commit, finishes after
 * it and stores its copy afterwards puts the pre-commit rows back into the cache,
 * where they live for the whole twenty-second TTL. The invalidation cannot win
 * that race, because it happened before the store.
 *
 * The key now carries the account's generation, and the generation is a counter in
 * the database that the write moves inside its own transaction (sql/049). So:
 *
 *   1. a read whose generation moved while it ran stores nothing;
 *   2. a copy stored under an older generation is never served;
 *   3. a read with no write behind it still caches, under its own generation.
 *
 * The straddle in (1) is made deterministic by the fake Redis: the cache lookup
 * itself commits the write, which is exactly the ordering the real race produces
 * when a write lands while a snapshot is being assembled.
 */
const live = PGlite ? describe : describe.skip;

const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const STALE = JSON.stringify({ account: { name: 'نسخة قديمة' } });

const env = {
  SESSION_SECRET: SECRET,
  ADMIN_GOOGLE_SUB: 'sub',
  UPSTASH_REDIS_REST_URL: 'https://eu1-example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'token',
} as unknown as Env;

interface Fake {
  store: Map<string, string>;
  gets: string[];
  sets: string[];
  onGet?: (key: string) => Promise<void>;
}

function fakeRedis(options: { seed?: Record<string, string>; onGet?: (key: string) => Promise<void> } = {}): Fake {
  const fake: Fake = {
    store: new Map(Object.entries(options.seed ?? {})),
    gets: [],
    sets: [],
    onGet: options.onGet,
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const [verb, ...rest] = decodeURIComponent(new URL(url).pathname).split('/').slice(1);
    const key = rest.join('/');
    if (verb === 'get') {
      fake.gets.push(key);
      if (fake.onGet) await fake.onGet(key);
      return new Response(JSON.stringify({ result: fake.store.get(key) ?? null }));
    }
    if (verb === 'set') {
      fake.sets.push(key);
      fake.store.set(key, String(init?.body ?? ''));
      return new Response(JSON.stringify({ result: 'OK' }));
    }
    if (verb === 'del') {
      fake.store.delete(key);
      return new Response(JSON.stringify({ result: 1 }));
    }
    return new Response(JSON.stringify({ result: null }));
  });
  return fake;
}

async function seeded() {
  const db = await migrated();
  await db.query(`update app_settings set value = '1' where key = 'multi_account_enabled'`);
  await db.query(
    `insert into accounts (id, google_sub, email, name, state, is_admin, session_version)
     values ($1::uuid, 'sub-user', 'u@example.com', 'مستخدم', 'active', false, 1)`,
    [USER],
  );
  await db.query(
    `insert into sessions (id, account_id, user_agent) values ($1::uuid, $2::uuid, 'Flutter/3.24')`,
    [SESSION, USER],
  );
  const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
  const { token } = await signSession({ sub: USER, sid: SESSION, sv: 1 }, SECRET);
  const request = apiRequest('/v1/snapshot', { method: 'GET', token });
  const write = apiRequest('/v1/account/notifications/prefs', {
    method: 'PATCH',
    token,
    body: { market: false },
  });
  return { db, ctx, request, write, token };
}

afterEach(() => vi.unstubAllGlobals());

live('row 10: a copy older than a commit cannot be stored or served', () => {
  it('does not publish a copy whose read straddled a write', async () => {
    const t = await seeded();
    // The cache lookup is where the concurrent write lands: it commits after the
    // generation was read for the key and before the body is assembled.
    const fake = fakeRedis({
      onGet: async () => {
        const res = await patchNotificationPrefs(t.write, env, t.ctx);
        expect(res.status).toBe(200);
      },
    });

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache')).toBe('MISS');
    // The answer is still the database's; what must not happen is that it is
    // stored under the generation this read started in.
    expect(fake.sets).toHaveLength(0);
    await t.db.close();
  });

  it('never serves a copy stored under an older generation', async () => {
    const t = await seeded();
    const fake = fakeRedis();
    const written = await patchNotificationPrefs(t.write, env, t.ctx);
    expect(written.status).toBe(200);
    const res = await getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    expect(res.headers.get('x-cache')).toBe('MISS');
    const asked = fake.gets;
    expect(asked.every((key) => !key.endsWith(':0'))).toBe(true);
    await t.db.close();
  });

  it('still caches a read no write interrupted, under its own generation', async () => {
    const t = await seeded();
    const fake = fakeRedis();
    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    expect(fake.sets).toHaveLength(1);
    expect(fake.sets[0]!.endsWith(':0')).toBe(true);
    await t.db.close();
  });
});
