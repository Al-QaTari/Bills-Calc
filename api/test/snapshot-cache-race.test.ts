import { describe, expect, it, vi } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { getSnapshot } from '../src/handlers/snapshot';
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
 * The fix is at the cause: the key carries a per-account generation, and a write
 * bumps it after its commit. A copy stored under the generation the reader started
 * in is then unreachable - every later reader looks under the next one - and a
 * reader whose read straddled the bump does not publish at all.
 *
 * These checks pin the three behaviours that make that true:
 *   1. a read whose generation moved while it ran stores nothing;
 *   2. a copy stored under an older generation is never served;
 *   3. a read with no write behind it still caches, under its own generation.
 */
const live = PGlite ? describe : describe.skip;

const cacheGet = vi.fn();
const cacheSet = vi.fn();
const cacheDelete = vi.fn();
const cacheGeneration = vi.fn();

vi.mock('../src/redis', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis')>();
  return {
    ...actual,
    cacheEnabled: () => true,
    cacheGet: (...args: Parameters<typeof actual.cacheGet>) => cacheGet(...args),
    cacheSet: (...args: Parameters<typeof actual.cacheSet>) => cacheSet(...args),
    cacheDelete: (...args: Parameters<typeof actual.cacheDelete>) => cacheDelete(...args),
    cacheGeneration: (...args: Parameters<typeof actual.cacheGeneration>) => cacheGeneration(...args),
    cacheBumpGeneration: vi.fn(async () => undefined),
  };
});

const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = { SESSION_SECRET: SECRET, ADMIN_GOOGLE_SUB: 'sub' } as unknown as Env;

async function seeded() {
  const db = await migrated();
  // The customer surface ships closed; a customer snapshot needs it open.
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
  return { db, ctx, request };
}

function reset() {
  cacheGet.mockReset().mockResolvedValue(null);
  cacheSet.mockReset().mockResolvedValue(undefined);
  cacheDelete.mockReset().mockResolvedValue(undefined);
  cacheGeneration.mockReset();
}

live('row 10: a copy older than a commit cannot be stored or served', () => {
  it('does not publish a copy whose read straddled a write', async () => {
    reset();
    const t = await seeded();
    // The generation the read starts in, then the one a commit moved it to.
    cacheGeneration.mockResolvedValueOnce('4').mockResolvedValue('5');

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache')).toBe('MISS');
    // The answer is still the database's, because it was read after the request
    // arrived; what must not happen is that it is stored for anyone else.
    expect(cacheSet).not.toHaveBeenCalled();
    await t.db.close();
  });

  it('never serves a copy stored under an older generation', async () => {
    reset();
    const t = await seeded();
    const stale = JSON.stringify({ account: { name: 'نسخة قديمة' } });
    // Only the old generation's entry exists in Redis.
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key.endsWith(':1') ? stale : null,
    );
    cacheGeneration.mockResolvedValue('2');

    const res = await getSnapshot(t.request, env, t.ctx);
    const body = (await res.json()) as { account: { name: string } };
    expect(body.account.name).not.toBe('نسخة قديمة');
    expect(res.headers.get('x-cache')).toBe('MISS');
    const asked = cacheGet.mock.calls.map((call) => call[1] as string);
    expect(asked.every((key) => !key.endsWith(':1'))).toBe(true);
    expect(asked.every((key) => key.includes(`${USER}:`) || key.includes(`snapshot-generation:${USER}`))).toBe(true);
    await t.db.close();
  });

  it('still caches a read no write interrupted, under its own generation', async () => {
    reset();
    const t = await seeded();
    cacheGeneration.mockResolvedValue('7');

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.status).toBe(200);
    expect(cacheSet).toHaveBeenCalledTimes(1);
    const [, key] = cacheSet.mock.calls[0] as unknown as [Env, string, string, number];
    expect(key).toContain(`${USER}:`);
    expect(key.endsWith(':7')).toBe(true);
    await t.db.close();
  });

  it('serves a hit under the current generation without touching the database', async () => {
    reset();
    const t = await seeded();
    const body = { account: { name: 'الحالي' }, dataUpdatedAt: '2026-12-22T00:00:00Z' };
    cacheGet.mockImplementation(async (_env: unknown, key: string) =>
      key.endsWith(':3') ? JSON.stringify(body) : null,
    );
    cacheGeneration.mockResolvedValue('3');

    const res = await getSnapshot(t.request, env, t.ctx);
    expect(res.headers.get('x-cache')).toBe('HIT');
    expect((await res.json()) as unknown).toMatchObject({ account: { name: 'الحالي' } });
    expect(cacheSet).not.toHaveBeenCalled();
    await t.db.close();
  });
});
