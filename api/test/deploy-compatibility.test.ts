import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrated, PGlite, apiRequest, pgliteSql } from './harness';
import { getSnapshot } from '../src/handlers/snapshot';
import { patchNotificationPrefs } from '../src/handlers/notifications';
import { signSession } from '../src/session';
import type { Env } from '../src/env';
import type { RequestContext } from '../src/request-context';

/**
 * Deploy order: the Worker can be live before the migration.
 *
 * The migrations are applied by hand in the Neon console, so a Worker that reads
 * `snapshot_generation` can be running before the table exists. That window must
 * not be an outage: the snapshot falls back to the database and caches nothing, and
 * a write still commits. It must not become an excuse either - only the structure
 * being absent is forgiven, and a counter that fails to move while the table exists
 * takes the write with it (see the last check).
 */
const live = PGlite ? describe : describe.skip;

const USER = '11111111-1111-4111-8111-111111111111';
const SESSION = '33333333-3333-4333-8333-333333333333';
const SECRET = 'test-secret-not-the-real-one-0123456789';
const env = {
  SESSION_SECRET: SECRET,
  ADMIN_GOOGLE_SUB: 'sub',
  UPSTASH_REDIS_REST_URL: 'https://eu1-example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'token',
} as unknown as Env;

afterEach(() => vi.unstubAllGlobals());

live('a database that has not run 049 yet', () => {
  async function seededWithout049() {
    const db = await migrated({ except: ['049_snapshot_generation.sql'] });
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
    return { db, ctx, token };
  }

  it('still serves the snapshot, from the database and with no cache', async () => {
    const gets: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      gets.push(decodeURIComponent(new URL(url).pathname));
      return new Response(JSON.stringify({ result: null }));
    });
    const t = await seededWithout049();
    const res = await getSnapshot(apiRequest('/v1/snapshot', { method: 'GET', token: t.token }), env, t.ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache')).toBe('MISS');
    // No key can be proven current without the counter, so the cache is not asked.
    expect(gets.filter((path) => path.startsWith('/get/bills:snapshot'))).toEqual([]);
    await t.db.close();
  });

  it('still commits a write, and says in the log that the migration is missing', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ result: null })));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t = await seededWithout049();
    const res = await patchNotificationPrefs(
      apiRequest('/v1/account/notifications/prefs', { method: 'PATCH', token: t.token, body: { market: false } }),
      env,
      t.ctx,
    );
    expect(res.status).toBe(200);
    const rows = await t.db.query<{ notify_market: boolean }>(
      'select notify_market from accounts where id = $1',
      [USER],
    );
    expect(rows.rows[0]?.notify_market).toBe(false);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('snapshot_generation_missing'))).toBe(true);
    errors.mockRestore();
    await t.db.close();
  });

  it('does not excuse a bump that fails once the table is there', async () => {
    // The fallback is for the structure being absent, not for the counter failing
    // to move. If a broken function were tolerated, the write would commit while
    // the generation stayed behind - and the copies written under it would be
    // served again, which is the defect 049 exists to remove. Only 42P01/42883 are
    // forgiven; anything else fails the write.
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ result: null })));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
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
    await db.query(`
      create or replace function snapshot_generation_bump(target uuid)
      returns void language plpgsql as $fn$
      begin
        raise exception 'the counter is not writable' using errcode = '42501';
      end $fn$;
    `);
    const ctx = { db: () => pgliteSql(db) } as unknown as RequestContext;
    const { token } = await signSession({ sub: USER, sid: SESSION, sv: 1 }, SECRET);

    await expect(
      patchNotificationPrefs(
        apiRequest('/v1/account/notifications/prefs', { method: 'PATCH', token, body: { market: false } }),
        env,
        ctx,
      ),
    ).rejects.toThrow();

    // The write went with it: a preference that committed without its bump is the
    // stale snapshot this whole change is about.
    const rows = await db.query<{ notify_market: boolean }>(
      'select notify_market from accounts where id = $1',
      [USER],
    );
    expect(rows.rows[0]?.notify_market).toBe(true);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('snapshot_generation_missing'))).toBe(false);
    errors.mockRestore();
    await db.close();
  });
});
