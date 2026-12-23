import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { bumpSnapshots, getSnapshot, readSnapshotGeneration } from '../src/handlers/snapshot';
import { withAccount } from '../src/db';
import { patchNotificationPrefs } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * A stale snapshot must be impossible, not unlikely.
 *
 * The generation used to live in Redis and be bumped after the commit. A bump that
 * did not land - Redis refusing, timing out, or the response being lost - left the
 * old generation current, and the copy written under it was served as current
 * until its twenty-second TTL ran out. Nothing in the Worker could notice, because
 * the thing that had to record the write was the thing that had failed. Suspending
 * the failing isolate narrowed the window; it did not close it, and every other
 * isolate kept serving.
 *
 * The counter now lives in the database (sql/049) and moves inside the write's own
 * transaction, so a committed write cannot leave it behind: if the counter does
 * not move, the write did not commit. Redis is left holding copies keyed by that
 * counter, and the worst a Redis failure can do is miss.
 *
 * These checks use a fake Redis over `fetch` rather than a mocked module, so the
 * whole path runs: the generation is read from the database, the key is built from
 * it, and the cache is asked for exactly that key.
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
  failWrites: boolean;
  down: boolean;
}

function fakeRedis(options: { seed?: Record<string, string>; failWrites?: boolean } = {}): Fake {
  const fake: Fake = {
    store: new Map(Object.entries(options.seed ?? {})),
    gets: [],
    sets: [],
    failWrites: options.failWrites ?? false,
    down: false,
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (fake.down) throw new Error('connection refused');
    const parsed = new URL(url);
    const [verb, ...rest] = decodeURIComponent(parsed.pathname).split('/').slice(1);
    const key = rest.join('/');
    if (verb === 'get') {
      fake.gets.push(key);
      return new Response(JSON.stringify({ result: fake.store.get(key) ?? null }));
    }
    if (verb === 'set' || verb === 'incr') {
      if (fake.failWrites) return new Response('nope', { status: 500 });
      fake.sets.push(key);
      if (verb === 'set') fake.store.set(key, String(init?.body ?? ''));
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

live('a copy can never outlive the write that changed it', () => {
  it('never serves a copy when the cache bump fails - the generation is in the database', async () => {
    // The failure Muse described: the copy exists under the generation the reader
    // would look up, and the bump that should have retired it fails.
    const fake = fakeRedis({
      seed: {
        [`bills:snapshot-generation:${USER}`]: 'abc',
      },
      failWrites: true,
    });
    const t = await seeded();

    // A copy from before the write, reachable under any key that names "abc".
    const getWithStale = fake.store.get.bind(fake.store);
    fake.store.get = (key: string) => (key.endsWith(':abc') ? STALE : getWithStale(key));

    const written = await patchNotificationPrefs(t.write, env, t.ctx);
    expect(written.status).toBe(200);

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: { name: string } };
    // The answer is the database's, and the stale copy was never even asked for.
    expect(body.account.name).not.toBe('نسخة قديمة');
    expect(fake.gets.every((key) => !key.endsWith(':abc'))).toBe(true);
    await t.db.close();
  });

  it('moves the generation inside the write, so the next read asks for a new key', async () => {
    const fake = fakeRedis();
    const t = await seeded();
    const before = await readSnapshotGeneration(pgliteSql(t.db), USER);
    expect(before).toBe('0');

    const written = await patchNotificationPrefs(t.write, env, t.ctx);
    expect(written.status).toBe(200);

    const after = await readSnapshotGeneration(pgliteSql(t.db), USER);
    expect(after).toBe('1');

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    // The reader asked for generation 1 and never for generation 0.
    expect(fake.gets.some((key) => key.endsWith(':1'))).toBe(true);
    expect(fake.gets.every((key) => !key.endsWith(':0'))).toBe(true);
    await t.db.close();
  });

  it('answers from the database when Redis is down entirely', async () => {
    const fake = fakeRedis();
    const t = await seeded();
    fake.down = true;
    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).toBe('مستخدم');
    await t.db.close();
  });

  it('still serves a copy under the current generation', async () => {
    const fake = fakeRedis();
    const t = await seeded();
    const first = await getSnapshot(t.request, env, t.ctx);
    expect(first.headers.get('x-cache')).toBe('MISS');
    // The published key names generation 0, which is what the counter says.
    expect(fake.sets.some((key) => key.endsWith(':0'))).toBe(true);

    const second = await getSnapshot(t.request, env, t.ctx);
    expect(second.headers.get('x-cache')).toBe('HIT');
    await t.db.close();
  });

  it('serves the database to another isolate after a failed bump', async () => {
    // The isolate that wrote may have failed its own bump; the isolate that reads
    // is a different process with no memory of that failure. This is the case the
    // per-isolate suspension could not cover, and the reason the generation had to
    // leave Redis: a fresh module instance must still see the write.
    const fake = fakeRedis({
      seed: { [`bills:snapshot-generation:${USER}`]: 'abc' },
      failWrites: true,
    });
    const getStale = fake.store.get.bind(fake.store);
    fake.store.get = (key: string) => (key.endsWith(':abc') ? STALE : getStale(key));
    const t = await seeded();
    const written = await patchNotificationPrefs(t.write, env, t.ctx);
    expect(written.status).toBe(200);

    vi.resetModules();
    const fresh = (await import('../src/handlers/snapshot')) as typeof import('../src/handlers/snapshot');
    const res = await fresh.getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    await t.db.close();
  });

  it('leaves the generation alone when the write rolls back', async () => {
    // The bump is a statement in the write's transaction, not a job queued after
    // it: a rollback takes it back, so the copies that are still correct are not
    // thrown away, and a commit cannot leave the counter behind.
    fakeRedis();
    const t = await seeded();
    const before = await readSnapshotGeneration(pgliteSql(t.db), USER);
    await expect(
      withAccount(pgliteSql(t.db), USER, async (tx) => {
        await bumpSnapshots(tx, USER);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    const after = await readSnapshotGeneration(pgliteSql(t.db), USER);
    expect(after).toBe(before);
    await t.db.close();
  });
});
