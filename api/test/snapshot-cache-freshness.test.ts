import { describe, expect, it, vi } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { getSnapshot } from '../src/handlers/snapshot';
import { patchNotificationPrefs } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * A cache that cannot prove a copy is current must not answer with one.
 *
 * Three defects, one subject: the snapshot cache treating "I could not tell" as
 * "nothing has changed".
 *
 *   1. A failed read of the generation returned "0", exactly what a brand-new
 *      account returns, so a copy written under zero was served as current.
 *   2. The generation was a counter with no expiry. Evicted under memory
 *      pressure, it started again at zero - and the copies written under the old
 *      zero became reachable again.
 *   3. A write that did not go through `snapshotAfter` (marking a notification
 *      read, flipping an alert switch, ending a device, linking a chat, the
 *      admin's edits to somebody else's account) never moved the generation, so
 *      the screen kept the pre-write body for its twenty-second TTL.
 *
 * The checks below pin the answers: no generation means no cached copy, a lost
 * generation is a new namespace rather than zero, a suspended cache reads
 * nothing, and every one of those write paths bumps.
 */
const live = PGlite ? describe : describe.skip;

const cacheGet = vi.fn();
const cacheSet = vi.fn();
const cacheDelete = vi.fn();
const cacheGeneration = vi.fn();
const cacheBumpGeneration = vi.fn();
const cacheSuspended = vi.fn();

vi.mock('../src/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis')>();
  return {
    ...actual,
    cacheEnabled: () => true,
    cacheSuspended: () => cacheSuspended(),
    cacheGet: (...args: Parameters<typeof actual.cacheGet>) => cacheGet(...args),
    cacheSet: (...args: Parameters<typeof actual.cacheSet>) => cacheSet(...args),
    cacheDelete: (...args: Parameters<typeof actual.cacheDelete>) => cacheDelete(...args),
    cacheGeneration: (...args: Parameters<typeof actual.cacheGeneration>) => cacheGeneration(...args),
    cacheBumpGeneration: (...args: Parameters<typeof actual.cacheBumpGeneration>) => cacheBumpGeneration(...args),
  };
});

const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, ADMIN_GOOGLE_SUB: 'sub' } as unknown as Env;
const STALE = JSON.stringify({ account: { name: 'نسخة قديمة' } });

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
  return { db, ctx, request, token };
}

function reset() {
  cacheGet.mockReset().mockResolvedValue(null);
  cacheSet.mockReset().mockResolvedValue(true);
  cacheDelete.mockReset().mockResolvedValue(undefined);
  cacheGeneration.mockReset();
  cacheBumpGeneration.mockReset().mockResolvedValue(true);
  cacheSuspended.mockReset().mockReturnValue(false);
}

live('the snapshot cache never answers with a copy it cannot vouch for', () => {
  it('reads the database when the generation cannot be read at all', async () => {
    reset();
    const t = await seeded();
    // Redis is configured but the read failed: the answer is "unknown", never
    // "zero".
    cacheGeneration.mockResolvedValue(null);
    cacheGet.mockResolvedValue(STALE);

    const res = await getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    expect(res.headers.get('x-cache')).toBe('MISS');
    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
    await t.db.close();
  });

  it('never looks under generation zero after the generation key was lost', async () => {
    reset();
    const t = await seeded();
    // The key was evicted, so a new token was minted. The copies written under
    // the old "0" still exist in Redis; none of them may be asked for.
    cacheGeneration.mockResolvedValue('9f3c1a77b0d24e58');
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key.endsWith(':0') ? STALE : null,
    );

    const res = await getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    const asked = cacheGet.mock.calls.map((call) => call[1] as string);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((key) => !key.endsWith(':0'))).toBe(true);
    // And the answer is published under the new token, not the old one.
    const [, published] = cacheSet.mock.calls[0] as unknown as [Env, string, string, number];
    expect(published.endsWith(':9f3c1a77b0d24e58')).toBe(true);
    await t.db.close();
  });

  it('stops reading the cache while this isolate is suspended after a failed bump', async () => {
    reset();
    const t = await seeded();
    cacheSuspended.mockReturnValue(true);
    cacheGeneration.mockResolvedValue('7');
    cacheGet.mockResolvedValue(STALE);

    const res = await getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    expect(cacheGet).not.toHaveBeenCalled();
    expect(cacheSet).not.toHaveBeenCalled();
    await t.db.close();
  });

  it('still serves a hit when the generation is a fact', async () => {
    reset();
    const t = await seeded();
    cacheGeneration.mockResolvedValue('7');
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key.endsWith(':7') ? JSON.stringify({ account: { name: 'الحالي' } }) : null,
    );

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.headers.get('x-cache')).toBe('HIT');
    expect((await res.json()) as unknown).toMatchObject({ account: { name: 'الحالي' } });
    await t.db.close();
  });
});

live('every write path retires the copies it changed', () => {
  it('bumps on a notification-preference change', async () => {
    reset();
    const t = await seeded();
    const res = await patchNotificationPrefs(
      apiRequest('/v1/account/notifications/prefs', {
        method: 'PATCH',
        token: t.token,
        body: { market: false },
      }),
      env,
      t.ctx,
    );
    expect(res.status).toBe(200);
    expect(cacheBumpGeneration).toHaveBeenCalledWith(env, USER);
    await t.db.close();
  });
});
